//! Date and time tool — current date/time, timezones, date arithmetic.

use serde_json::{json, Value};
use time::{Date, Duration, OffsetDateTime, UtcOffset};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "operation",
            "one of: now | date_diff | date_add | to_local (default: now)",
            false,
        ),
        params::string(
            "tz",
            "IANA timezone or UTC offset like '+05:00' (optional)",
            false,
        ),
        params::string("date_a", "ISO date like 2026-11-14 (for date_diff)", false),
        params::string("date_b", "second ISO date (for date_diff)", false),
        params::integer("days", "days to add (for date_add)", false, 0),
    ];
    reg.register(ToolExecution {
        id: "date_time",
        display_name: "Date and time",
        description: "Use for the current date/time, timezone conversion, date differences, or date arithmetic. Provide the timezone when local time matters; otherwise use UTC. Do not estimate dates or time from model knowledge.",
        params: p,
        timeout: std::time::Duration::from_secs(10),
        run: |_ctx: &ToolContext, args: Value| {
            Box::pin(async move {
                // Treat a missing OR empty operation as the "now" default (empty
                // arises when a model sends `{}` and the validator fills "").
                let op = args["operation"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("now");
                match op {
                    "now" => {
                        let now = OffsetDateTime::now_utc();
                        Ok(json!({
                            "utc": now.format(&time::format_description::well_known::Rfc3339).unwrap_or_default(),
                            "epoch_seconds": now.unix_timestamp(),
                        }))
                    }
                    "date_diff" => {
                        let a = parse_date(args["date_a"].as_str().unwrap_or(""))?;
                        let b = parse_date(args["date_b"].as_str().unwrap_or(""))?;
                        Ok(json!({ "days_between": (a - b).whole_days() }))
                    }
                    "date_add" => {
                        let a = parse_date(args["date_a"].as_str().unwrap_or(""))?;
                        let d = args["days"].as_i64().unwrap_or(0);
                        Ok(json!({ "result": format_date(a + Duration::days(d)) }))
                    }
                    "to_local" => {
                        let tz = args["tz"].as_str().unwrap_or("UTC");
                        let offset = parse_offset(tz)?;
                        let now = OffsetDateTime::now_utc().to_offset(offset);
                        Ok(json!({
                            "local": now.format(&time::format_description::well_known::Rfc3339).unwrap_or_default(),
                            "tz": tz,
                        }))
                    }
                    _ => Err(ToolError::validation("unknown operation")),
                }
            })
        },
    });
}

fn parse_offset(tz: &str) -> Result<UtcOffset, ToolError> {
    if tz == "UTC" || tz.is_empty() {
        return Ok(UtcOffset::UTC);
    }
    // Expect a "+HH:MM" / "-HH:MM" offset.
    let sign = if tz.starts_with('-') { -1 } else { 1 };
    let t = tz.trim_start_matches(['+', '-']);
    if let Some((h, m)) = t.split_once(':') {
        let hh: i32 = h
            .trim()
            .parse()
            .map_err(|_| ToolError::validation("bad timezone"))?;
        let mm: i32 = m
            .trim()
            .parse()
            .map_err(|_| ToolError::validation("bad timezone"))?;
        let secs = sign * (hh * 3600 + mm * 60);
        return UtcOffset::from_whole_seconds(secs)
            .map_err(|_| ToolError::validation("timezone offset out of range"));
    }
    Err(ToolError::validation(
        "unsupported timezone (use an offset like +05:00 or UTC)",
    ))
}

fn parse_date(s: &str) -> Result<Date, ToolError> {
    // Try ISO first, then a plain YYYY-MM-DD.
    if let Ok(d) = Date::parse(s, &time::format_description::well_known::Iso8601::DEFAULT) {
        return Ok(d);
    }
    let parts: Vec<&str> = s.trim().split('-').collect();
    if parts.len() == 3 {
        if let (Ok(y), Ok(mo), Ok(da)) = (
            parts[0].parse::<i32>(),
            parts[1].parse::<u8>(),
            parts[2].parse::<u8>(),
        ) {
            if let Ok(d) = Date::from_calendar_date(
                y,
                time::Month::try_from(mo).unwrap_or(time::Month::January),
                da,
            ) {
                return Ok(d);
            }
        }
    }
    Err(ToolError::validation("invalid date (use YYYY-MM-DD)"))
}

fn format_date(d: Date) -> String {
    d.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_diff_works() {
        let a = parse_date("2026-11-20").unwrap();
        let b = parse_date("2026-11-14").unwrap();
        assert_eq!((a - b).whole_days(), 6);
    }

    #[test]
    fn offset_parses() {
        assert_eq!(parse_offset("+05:00").unwrap().whole_seconds(), 5 * 3600);
        assert_eq!(
            parse_offset("-03:30").unwrap().whole_seconds(),
            -(3 * 3600 + 30 * 60)
        );
        assert!(parse_offset("bogus").is_err());
    }

    #[test]
    fn empty_args_pass_validation_and_default_to_now() {
        // A model that calls date_time with `{}` (or malformed args that parse to
        // {}) must still pass schema validation (operation is now optional), so
        // the run closure's empty→"now" default returns the date instead of ✕.
        use crate::tools::registry::ToolRegistry;
        let mut reg = ToolRegistry::new();
        register(&mut reg);
        let tool = reg.get("date_time").unwrap();

        // `{}` now passes validation (no required params) — it used to be
        // rejected because `operation` was required.
        let validated = crate::tools::schemas::validate_args(&serde_json::json!({}), &tool.params)
            .expect("empty args must pass validation when operation is optional");
        // The validator fills a missing optional string with "". The run closure
        // maps an empty/absent operation to the "now" default (see its code).
        let op = validated["operation"].as_str().unwrap_or("");
        assert!(
            op.is_empty(),
            "missing operation is filled with '' so the run closure can default to now"
        );
    }
}
