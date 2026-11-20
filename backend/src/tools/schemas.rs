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

#[derive(Debug, Clone, Copy)]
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
pub fn validate_args(args: &Value, params: &[Param]) -> Result<Value, ToolError> {
    let obj = args
        .as_object()
        .ok_or_else(|| ToolError::validation("tool call arguments must be a JSON object"))?;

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
