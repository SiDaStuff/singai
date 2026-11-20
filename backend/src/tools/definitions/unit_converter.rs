//! Unit converter tool — length, weight, temperature, volume, speed, area,
//! time, and common digital storage.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

use super::parse_num;

/// (unit -> factor to base); temperature handled separately.
fn factor(category: &str, unit: &str) -> Option<f64> {
    /// A statically-typed lookup table for one category.
    const UNITS: &[(&str, &[(&str, f64)])] = &[
        (
            "length",
            &[
                ("m", 1.0),
                ("meter", 1.0),
                ("meters", 1.0),
                ("km", 1000.0),
                ("kilometer", 1000.0),
                ("kilometers", 1000.0),
                ("cm", 0.01),
                ("centimeter", 0.01),
                ("mm", 0.001),
                ("mile", 1609.344),
                ("miles", 1609.344),
                ("ft", 0.3048),
                ("foot", 0.3048),
                ("feet", 0.3048),
                ("in", 0.0254),
                ("inch", 0.0254),
                ("inches", 0.0254),
                ("yd", 0.9144),
                ("yard", 0.9144),
                ("yards", 0.9144),
            ],
        ),
        (
            "weight",
            &[
                ("kg", 1.0),
                ("kilogram", 1.0),
                ("kilograms", 1.0),
                ("g", 0.001),
                ("gram", 0.001),
                ("grams", 0.001),
                ("mg", 0.000001),
                ("lb", 0.45359237),
                ("lbs", 0.45359237),
                ("pound", 0.45359237),
                ("pounds", 0.45359237),
                ("oz", 0.028349523),
                ("ounce", 0.028349523),
                ("ounces", 0.028349523),
                ("t", 1000.0),
                ("tonne", 1000.0),
                ("tonnes", 1000.0),
            ],
        ),
        (
            "volume",
            &[
                ("l", 1.0),
                ("liter", 1.0),
                ("liters", 1.0),
                ("litre", 1.0),
                ("litres", 1.0),
                ("ml", 0.001),
                ("milliliter", 0.001),
                ("milliliters", 0.001),
                ("m3", 1000.0),
                ("cubic meter", 1000.0),
                ("cubic meters", 1000.0),
                ("gal", 3.785411784),
                ("us gallon", 3.785411784),
                ("cup", 0.236588),
                ("cups", 0.236588),
                ("fl oz", 0.0295735),
                ("floz", 0.0295735),
            ],
        ),
        (
            "speed",
            &[
                ("m/s", 1.0),
                ("mps", 1.0),
                ("km/h", 0.2777778),
                ("kph", 0.2777778),
                ("kmph", 0.2777778),
                ("mph", 0.44704),
                ("knot", 0.514444),
                ("knots", 0.514444),
            ],
        ),
        (
            "area",
            &[
                ("m2", 1.0),
                ("sqm", 1.0),
                ("square meter", 1.0),
                ("km2", 1_000_000.0),
                ("sqkm", 1_000_000.0),
                ("ha", 10_000.0),
                ("hectare", 10_000.0),
                ("hectares", 10_000.0),
                ("acre", 4046.85642),
                ("acres", 4046.85642),
                ("ft2", 0.09290304),
                ("sqft", 0.09290304),
            ],
        ),
        (
            "time",
            &[
                ("s", 1.0),
                ("sec", 1.0),
                ("second", 1.0),
                ("seconds", 1.0),
                ("min", 60.0),
                ("minute", 60.0),
                ("minutes", 60.0),
                ("h", 3600.0),
                ("hour", 3600.0),
                ("hours", 3600.0),
                ("day", 86400.0),
                ("days", 86400.0),
                ("week", 604800.0),
                ("weeks", 604800.0),
            ],
        ),
        (
            "storage",
            &[
                ("b", 1.0),
                ("byte", 1.0),
                ("bytes", 1.0),
                ("kb", 1024.0),
                ("kilobyte", 1024.0),
                ("kilobytes", 1024.0),
                ("mb", 1024.0 * 1024.0),
                ("megabyte", 1024.0 * 1024.0),
                ("gb", 1024.0 * 1024.0 * 1024.0),
                ("gigabyte", 1024.0 * 1024.0 * 1024.0),
                ("tb", 1_099_511_627_776.0),
                ("terabyte", 1_099_511_627_776.0),
            ],
        ),
    ];

    UNITS
        .iter()
        .find(|(c, _)| *c == category)
        .and_then(|(_, units)| units.iter().find(|(u, _)| *u == unit))
        .map(|(_, f)| *f)
}

fn temp_convert(value: f64, from: &str, to: &str) -> Option<f64> {
    let c = match from {
        "c" | "celsius" | "celsius deg" => value,
        "f" | "fahrenheit" => (value - 32.0) * 5.0 / 9.0,
        "k" | "kelvin" => value - 273.15,
        _ => return None,
    };
    match to {
        "c" | "celsius" => Some(c),
        "f" | "fahrenheit" => Some(c * 9.0 / 5.0 + 32.0),
        "k" | "kelvin" => Some(c + 273.15),
        _ => None,
    }
}

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![
        params::string(
            "category",
            "length | weight | temperature | volume | speed | area | time | storage",
            true,
        ),
        params::string(
            "value",
            "numeric value to convert (may be '50%' or a fraction)",
            true,
        ),
        params::string("from", "source unit (e.g. 'in', 'kg', 'mb')", true),
        params::string("to", "target unit (e.g. 'cm', 'lb', 'gb')", true),
    ];
    reg.register(ToolExecution {
        id: "unit_converter",
        display_name: "Unit converter",
        description: "Convert between units (length, weight, temperature, volume, speed, area, time, storage).",
        params: p,
        timeout: std::time::Duration::from_secs(10),
        run: |_ctx: &ToolContext, args: Value| {
            Box::pin(async move {
                let category = args["category"].as_str().unwrap_or_default().trim().to_lowercase();
                let value = parse_num(args["value"].as_str().unwrap_or(""))
                    .ok_or_else(|| ToolError::validation("invalid numeric value"))?;
                let from = args["from"].as_str().unwrap_or_default().trim().to_lowercase();
                let to = args["to"].as_str().unwrap_or_default().trim().to_lowercase();

                let result = if category == "temperature" {
                    temp_convert(value, &from, &to)
                } else {
                    let fa = factor(&category, &from).ok_or_else(|| ToolError::validation("unknown unit or category"))?;
                    let fb = factor(&category, &to).ok_or_else(|| ToolError::validation("unknown unit or category"))?;
                    Some(value * fa / fb)
                }
                .ok_or_else(|| ToolError::validation("unknown unit or category"))?;

                Ok(json!({
                    "value": value, "from": from, "to": to, "category": category,
                    "result": round(result),
                    "result_text": format!("{value} {from} = {} {to}", round(result)),
                }))
            })
        },
    });
}

fn round(v: f64) -> f64 {
    (v * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_convert() {
        let r = factor("length", "in").unwrap() / factor("length", "cm").unwrap();
        assert!((r - 0.0254 / 0.01).abs() < 1e-9);
    }
    #[test]
    fn temperature() {
        assert_eq!(temp_convert(0.0, "c", "f").unwrap(), 32.0);
        assert_eq!(temp_convert(100.0, "c", "k").unwrap(), 373.15);
        assert_eq!(temp_convert(32.0, "f", "c").unwrap(), 0.0);
    }
    #[test]
    fn storage_decimal_binary() {
        let f = factor("storage", "mb").unwrap() / factor("storage", "kb").unwrap();
        assert_eq!(f, 1024.0);
    }
}
