//! JSON Schema for tool arguments, plus a light runtime validator.
//!
//! Each tool declares a JSON Schema describing its arguments. The same schema is:
//!   * serialized to send to the model (so it knows the call shape), and
//!   * used server-side to reject invalid calls before execution.

use serde_json::Value;

use super::errors::ToolError;

/// A named parameter of a tool.
#[derive(Debug, Clone)]
pub struct Param {
    pub name: &'static str,
    pub ty: ParamType,
    pub description: &'static str,
    pub required: bool,
    /// Optional JSON default (used to fill missing optional params).
    pub default: Option<Value>,
    /// Optional full JSON Schema (non-null) describing this argument's shape.
    /// When set, it is embedded verbatim in the schema sent to the model (the
    /// `ty` is still used for runtime validation: `Json` requires the value to be
    /// an object or array). Lets a tool describe a rich nested argument (e.g. a
    /// task list) that the flat `ParamType` vocabulary cannot express.
    pub custom_schema: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ParamType {
    String,
    Number,
    Integer,
    Boolean,
    /// Array of strings.
    Strings,
    /// Arbitrary JSON value (object or array). Use with `custom_schema` to give
    /// the model a precise shape; runtime validation just checks it is not a
    /// scalar.
    Json,
}

impl ParamType {
    fn as_json_type(&self) -> &'static str {
        match self {
            ParamType::String => "string",
            ParamType::Number => "number",
            ParamType::Integer => "integer",
            ParamType::Boolean => "boolean",
            ParamType::Strings => "array",
            ParamType::Json => "object",
        }
    }
}

/// Build a JSON Schema object from a list of params.
pub fn schema_from_params(params: &[Param]) -> serde_json::Value {
    let mut properties = serde_json::Map::new();
    let mut required = Vec::new();
    for p in params {
        let mut prop = serde_json::json!({
            "type": p.ty.as_json_type(),
            "description": p.description,
        });
        // An explicit nested JSON Schema wins over the flat type hint.
        if let Some(custom) = &p.custom_schema {
            prop = custom.clone();
            prop["description"] = serde_json::Value::String(p.description.to_string());
        }
        if matches!(p.ty, ParamType::Strings) {
            prop["items"] = serde_json::json!({ "type": "string" });
        }
        if let Some(d) = &p.default {
            prop["default"] = d.clone();
        }
        properties.insert(p.name.to_string(), prop);
        if p.required {
            required.push(p.name.to_string());
        }
    }
    serde_json::json!({
        "type": "object",
        "properties": properties,
        "required": required,
        "additionalProperties": false,
    })
}

/// Validate a tool-call arguments object against its declared params.
///
/// Rejects unknown keys, wrong types for known keys, and missing required keys.
///
/// Models frequently emit a single string instead of an object (the whole
/// arguments payload as `"{\"path\": \"src/main.rs\"}"`-style text, or just the
/// value of the only required argument). To keep the agent usable, this
/// validator COERCES that case: when a call passes a bare JSON string and the
/// tool has exactly one required string parameter, the string is wrapped into
/// `{param: value}`. Same for a bare value matching a single param.
pub fn validate_args(args: &Value, params: &[Param]) -> Result<Value, ToolError> {
    // Recover only unambiguous transport shapes, never guess a missing value.
    // Some providers double-encode their argument object or wrap it in `args`.
    // Bound decoding so pathological strings cannot recurse indefinitely.
    let mut normalized = args.clone();
    for _ in 0..3 {
        match &normalized {
            Value::String(s) => {
                if let Ok(decoded) = serde_json::from_str::<Value>(s) {
                    if decoded.is_object() || decoded.is_string() {
                        normalized = decoded;
                        continue;
                    }
                }
            }
            Value::Object(obj) if obj.len() == 1 => {
                let (key, value) = obj.iter().next().unwrap();
                if !params.iter().any(|p| p.name == key)
                    && matches!(key.as_str(), "args" | "arguments" | "parameters" | "input")
                    && (value.is_object() || value.is_string())
                {
                    normalized = value.clone();
                    continue;
                }
            }
            _ => {}
        }
        break;
    }
    let args = &normalized;
    if !args.is_object() {
        let required: Vec<_> = params.iter().filter(|p| p.required).collect();
        if let ([only], Value::String(s)) = (required.as_slice(), args) {
            if only.ty == ParamType::String {
                let mut map = serde_json::Map::new();
                map.insert(only.name.to_string(), Value::String(s.clone()));
                // Re-enter only with an object containing a real schema key.
                return validate_args(&Value::Object(map), params);
            }
        }
        if params.iter().all(|p| !p.required) {
            // A bare scalar for a tool with no required params: treat as {}.
            if args.is_null() || args.is_boolean() || args.is_number() {
                return validate_args(&Value::Object(serde_json::Map::new()), params);
            }
        }
        return Err(ToolError::validation(
            "tool call arguments must be a JSON object",
        ));
    }

    let obj = args.as_object().unwrap();

    // Reject unknown keys (prevents model-driven schema abuse).
    for key in obj.keys() {
        if !params.iter().any(|p| p.name == key) {
            return Err(ToolError::validation(format!("unknown argument '{key}'")));
        }
    }

    let mut out = serde_json::Map::new();
    for p in params {
        let present = obj.get(p.name);
        let value = match present {
            Some(v) => {
                if !type_matches(v, p.ty) {
                    return Err(ToolError::validation(format!(
                        "argument '{}' must be {}",
                        p.name,
                        p.ty.as_json_type()
                    )));
                }
                v.clone()
            }
            None if p.required => {
                return Err(ToolError::validation(format!(
                    "missing required argument '{}'",
                    p.name
                )))
            }
            None => match &p.default {
                Some(d) => d.clone(),
                None => match p.ty {
                    ParamType::String => Value::String(String::new()),
                    ParamType::Strings => Value::Array(vec![]),
                    _ => Value::Null,
                },
            },
        };
        out.insert(p.name.to_string(), value);
    }
    Ok(Value::Object(out))
}

fn type_matches(v: &Value, ty: ParamType) -> bool {
    match ty {
        ParamType::String => v.is_string(),
        ParamType::Number => v.is_number(),
        ParamType::Integer => v.is_i64() || v.is_u64(),
        ParamType::Boolean => v.is_boolean(),
        ParamType::Strings => v.is_array() && v.as_array().unwrap().iter().all(|x| x.is_string()),
        ParamType::Json => v.is_object() || v.is_array(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_fills_defaults() {
        let params = vec![
            Param {
                name: "query",
                ty: ParamType::String,
                description: "the query",
                required: true,
                default: None,
                custom_schema: None,
            },
            Param {
                name: "max_results",
                ty: ParamType::Integer,
                description: "count",
                required: false,
                default: Some(Value::from(5)),
                custom_schema: None,
            },
        ];
        let schema = schema_from_params(&params);
        assert_eq!(schema["required"].as_array().unwrap().len(), 1);

        let ok = validate_args(&serde_json::json!({"query": "cats"}), &params).unwrap();
        assert_eq!(ok["max_results"], 5);

        assert!(validate_args(&serde_json::json!({"foo": 1}), &params).is_err());
        assert!(validate_args(&serde_json::json!({"query": 1}), &params).is_err());
        assert!(validate_args(&serde_json::json!({}), &params).is_err());
    }

    #[test]
    fn argument_transport_recovery_is_unambiguous_and_still_validates() {
        let path = vec![super::super::definitions::params::string(
            "path", "file", true,
        )];
        for args in [
            serde_json::json!("src/main.rs"),
            serde_json::json!(r#"{"path":"src/main.rs"}"#),
            serde_json::json!({"args": {"path": "src/main.rs"}}),
            serde_json::json!({"arguments": r#"{"path":"src/main.rs"}"#}),
        ] {
            assert_eq!(validate_args(&args, &path).unwrap()["path"], "src/main.rs");
        }
        for invalid in [
            serde_json::json!({}),
            serde_json::json!({"file": "src/main.rs"}),
            serde_json::json!({"path": 5}),
            serde_json::json!({"args": {"path": "src/main.rs"}, "extra": true}),
        ] {
            assert!(validate_args(&invalid, &path).is_err(), "{invalid}");
        }
        let two_required = vec![
            super::super::definitions::params::string("path", "file", true),
            super::super::definitions::params::string("content", "text", true),
        ];
        assert!(validate_args(&serde_json::json!("file.rs"), &two_required).is_err());
        // A real schema argument called `input` is never unwrapped.
        let input = vec![super::super::definitions::params::string(
            "input", "text", true,
        )];
        assert_eq!(
            validate_args(&serde_json::json!({"input":"hello"}), &input).unwrap()["input"],
            "hello"
        );
    }

    #[test]
    fn json_param_embeds_custom_schema_and_validates() {
        let tasks_schema = serde_json::json!({
            "type": "array",
            "description": "the task list",
            "items": {
                "type": "object",
                "properties": {
                    "title": { "type": "string" },
                    "key": { "type": "string" },
                    "dependencies": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["title"]
            }
        });
        let params = vec![
            Param {
                name: "tasks",
                ty: ParamType::Json,
                description: "the task list",
                required: true,
                default: None,
                custom_schema: Some(tasks_schema.clone()),
            },
            Param {
                name: "note",
                ty: ParamType::Json,
                description: "optional object",
                required: false,
                default: None,
                custom_schema: None,
            },
        ];
        // The model-facing schema embeds the full nested JSON Schema.
        let schema = schema_from_params(&params);
        assert_eq!(schema["properties"]["tasks"], tasks_schema);
        assert!(schema["required"]
            .as_array()
            .unwrap()
            .contains(&"tasks".into()));
        // Objects and arrays are accepted for Json params.
        let ok = validate_args(
            &serde_json::json!({"tasks": [{"title": "A", "key": "t1"}]}),
            &params,
        )
        .unwrap();
        assert_eq!(ok["tasks"][0]["title"], "A");
        // A scalar is rejected for a Json param.
        assert!(validate_args(&serde_json::json!({"tasks": "not-an-array"}), &params).is_err());
    }
}
