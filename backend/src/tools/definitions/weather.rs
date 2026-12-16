//! Weather tool — Open-Meteo (free, non-commercial terms; CC BY 4.0 attribution).
//!
//! Location is specified by the user/model (we never infer a location). Forecasts
//! are cached to respect request limits. Attribution is included in results.

use serde_json::{json, Value};

use super::params;
use crate::auth::now_unix;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string("city", "city name / location to look up", true),
        params::string("units", "metric | imperial (default metric)", false),
        params::integer(
            "forecast_days",
            "0 for current, else number of forecast days",
            false,
            1,
        ),
    ];
    reg.register(ToolExecution {
        id: "weather",
        display_name: "Weather",
        description: "Get current weather or a short forecast for a location the user named. Ask for a location if none is available; never infer one from profile or network data. Use forecast_days 0 for current conditions. Do not use for historical weather.",
        params: p,
        timeout: std::time::Duration::from_secs(30),
        run: |ctx: &ToolContext, args: Value| {
            let db = ctx.db.clone();
            let user_id = ctx.user_id;
            Box::pin(async move { run_weather(&db, user_id, args).await })
        },
    });
}

async fn run_weather(db: &sqlx::SqlitePool, user_id: i64, args: Value) -> Result<Value, ToolError> {
    let city = args["city"].as_str().unwrap_or_default().trim();
    if city.is_empty() {
        return Err(ToolError::validation("city is required"));
    }
    let units = args["units"].as_str().unwrap_or("metric");
    let forecast_days = args["forecast_days"].as_i64().unwrap_or(1).clamp(0, 7);

    // Cache forecasts per (city, forecast_days, units) for 15 min.
    let cache_key = format!("{}|{forecast_days}|{units}", city.to_lowercase());
    let since = now_unix() - 15 * 60;
    let cached: Option<(String,)> = sqlx::query_as(
        "SELECT value FROM tool_cache WHERE user_id = ? AND kind = 'weather' AND query = ? AND created_at >= ?",
    )
    .bind(user_id).bind(&cache_key).bind(since)
    .fetch_optional(db).await
    .map_err(|_| ToolError::failure("database error"))?;
    if let Some((v,)) = cached {
        if let Ok(value) = serde_json::from_str::<Value>(&v) {
            return Ok(value);
        }
    }

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(8))
        .timeout(std::time::Duration::from_secs(25))
        .build()
        .map_err(|_| ToolError::failure("could not build http client"))?;

    // Geocoding lookup.
    let geo: Value = client
        .get("https://geocoding-api.open-meteo.com/v1/search")
        .query(&[("name", city), ("count", "1"), ("language", "en")])
        .send()
        .await
        .map_err(|_| ToolError::unavailable("Weather provider unavailable."))?
        .json()
        .await
        .unwrap_or(Value::Null);
    let first = geo
        .get("results")
        .and_then(|r| r.as_array())
        .and_then(|a| a.first());
    let (lat, lon, name) = match first {
        Some(r) => (
            r.get("latitude").and_then(|x| x.as_f64()),
            r.get("longitude").and_then(|x| x.as_f64()),
            r.get("name")
                .and_then(|x| x.as_str())
                .unwrap_or(city)
                .to_string(),
        ),
        None => return Err(ToolError::validation("location not found")),
    };
    let (lat, lon) = match (lat, lon) {
        (Some(lat), Some(lon)) => (lat, lon),
        _ => return Err(ToolError::validation("location not found")),
    };

    let temp_unit = if units == "imperial" {
        "fahrenheit"
    } else {
        "celsius"
    };
    let wind_unit = if units == "imperial" { "mph" } else { "kmh" };
    let mut params = vec![
        ("latitude", lat.to_string()),
        ("longitude", lon.to_string()),
        (
            "current",
            "temperature_2m,weather_code,wind_speed_10m,relative_humidity_2m".into(),
        ),
        ("temperature_unit", temp_unit.into()),
        ("wind_speed_unit", wind_unit.into()),
        ("timezone", "auto".into()),
    ];
    if forecast_days > 0 {
        params.push(("daily", "temperature_2m_max,temperature_2m_min".into()));
        params.push(("forecast_days", forecast_days.to_string()));
    }
    let resp: Value = client
        .get("https://api.open-meteo.com/v1/forecast")
        .query(&params)
        .send()
        .await
        .map_err(|_| ToolError::unavailable("Weather provider unavailable."))?
        .json()
        .await
        .unwrap_or(Value::Null);

    let current = resp.get("current");
    let out = json!({
        "location": name,
        "attribution": "Weather data © Open-Meteo (CC BY 4.0)",
        "current": current,
        "daily": resp.get("daily"),
        "units_flag": units,
    });

    let _ = sqlx::query(
        "INSERT INTO tool_cache (user_id, kind, query, value, created_at) VALUES (?, 'weather', ?, ?, ?)",
    )
    .bind(user_id).bind(&cache_key).bind(out.to_string()).bind(now_unix())
    .execute(db).await;
    // Bound the persistent result cache (TTL-based eviction).
    crate::tools::support::prune_tool_cache(db, 60 * 16).await;

    Ok(out)
}
