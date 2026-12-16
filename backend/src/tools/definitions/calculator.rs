//! Calculator tool — safe server-side arithmetic.
//!
//! Uses a small recursive-descent parser. It never executes arbitrary Rust,
//! shell, JavaScript or Python; only a fixed grammar (numbers, `+ - * / ^ %`,
//! parentheses, and common math functions) is evaluated.

use serde_json::{json, Value};

use super::params;
use crate::tools::errors::ToolError;
use crate::tools::registry::{ToolContext, ToolExecution, ToolRegistry};

pub fn register(reg: &mut ToolRegistry) {
    let p = vec![params::string(
        "expression",
        "arithmetic expression, e.g. '(2 + 3) * 4'",
        true,
    )];
    reg.register(ToolExecution {
        id: "calculator",
        display_name: "Calculator",
        description: "Evaluate an exact arithmetic expression when calculation affects the answer. Pass the expression as text; supported operations include +, -, *, /, ^, %, parentheses, and common math functions. Do not use for prose or unsupported symbolic algebra; report the returned value accurately.",
        params: p,
        timeout: std::time::Duration::from_secs(10),
        run: |_ctx: &ToolContext, args: Value| {
            Box::pin(async move {
                let expr = args["expression"].as_str().unwrap_or_default();
                let value = eval(expr)
                    .ok_or_else(|| ToolError::validation("invalid arithmetic expression"))?;
                Ok(json!({ "expression": expr, "result": value }))
            })
        },
    });
}

/// Evaluate an arithmetic expression. Returns None on syntax/domain errors.
pub fn eval(input: &str) -> Option<f64> {
    // Only allow expected characters up front.
    let mut parser = Parser::new(input);
    let val = parser.parse_expr()?;
    parser.skip_ws();
    if !parser.at_end() {
        return None;
    }
    Some(val)
}

struct Parser<'a> {
    chars: Vec<char>,
    pos: usize,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> Parser<'a> {
    fn new(s: &str) -> Self {
        Parser {
            chars: s.chars().collect(),
            pos: 0,
            _marker: std::marker::PhantomData,
        }
    }
    fn skip_ws(&mut self) {
        while self.peek().map(|c| c.is_whitespace()).unwrap_or(false) {
            self.pos += 1;
        }
    }
    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }
    fn at_end(&self) -> bool {
        self.pos >= self.chars.len()
    }
    fn eat(&mut self, c: char) -> bool {
        self.skip_ws();
        if self.peek() == Some(c) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn parse_expr(&mut self) -> Option<f64> {
        self.parse_add_sub()
    }

    fn parse_add_sub(&mut self) -> Option<f64> {
        let mut value = self.parse_mul_div()?;
        loop {
            self.skip_ws();
            match self.peek() {
                Some('+') => {
                    self.pos += 1;
                    value += self.parse_mul_div()?;
                }
                Some('-') => {
                    self.pos += 1;
                    value -= self.parse_mul_div()?;
                }
                _ => break,
            }
        }
        Some(value)
    }

    fn parse_mul_div(&mut self) -> Option<f64> {
        let mut value = self.parse_pow()?;
        loop {
            self.skip_ws();
            match self.peek() {
                Some('*') => {
                    self.pos += 1;
                    value *= self.parse_pow()?;
                }
                Some('/') => {
                    self.pos += 1;
                    let d = self.parse_pow()?;
                    if d == 0.0 {
                        return None;
                    }
                    value /= d;
                }
                Some('%') => {
                    self.pos += 1;
                    let d = self.parse_pow()?;
                    if d == 0.0 {
                        return None;
                    }
                    value %= d;
                }
                _ => break,
            }
        }
        Some(value)
    }

    fn parse_pow(&mut self) -> Option<f64> {
        let base = self.parse_unary()?;
        if self.eat('^') {
            let exp = self.parse_pow()?;
            return Some(base.powf(exp));
        }
        Some(base)
    }

    fn parse_unary(&mut self) -> Option<f64> {
        self.skip_ws();
        if self.eat('-') {
            return Some(-self.parse_unary()?);
        }
        if self.eat('+') {
            return self.parse_unary();
        }
        self.parse_primary()
    }

    fn parse_primary(&mut self) -> Option<f64> {
        self.skip_ws();
        if self.eat('(') {
            let v = self.parse_expr()?;
            if !self.eat(')') {
                return None;
            }
            return Some(v);
        }
        // Function calls: name( ... )
        let name = self.read_name();
        if !name.is_empty() {
            if !self.eat('(') {
                return None;
            }
            let arg = self.parse_expr()?;
            if !self.eat(')') {
                return None;
            }
            return math_func(&name, arg);
        }
        self.parse_number()
    }

    fn read_name(&mut self) -> String {
        self.skip_ws();
        let start = self.pos;
        while let Some(c) = self.peek() {
            if c.is_alphabetic() {
                self.pos += 1;
            } else {
                break;
            }
        }
        self.chars[start..self.pos].iter().collect()
    }

    fn parse_number(&mut self) -> Option<f64> {
        self.skip_ws();
        let start = self.pos;
        let mut dot = false;
        let mut e = false;
        while let Some(c) = self.peek() {
            if c.is_ascii_digit() {
                self.pos += 1;
            } else if c == '.' && !dot && !e {
                dot = true;
                self.pos += 1;
            } else if (c == 'e' || c == 'E') && !e {
                e = true;
                self.pos += 1;
            } else if (c == '+' || c == '-') && e && self.chars.get(self.pos - 1) == Some(&'e') {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            return None;
        }
        let s: String = self.chars[start..self.pos].iter().collect();
        s.parse::<f64>().ok()
    }
}

fn math_func(name: &str, arg: f64) -> Option<f64> {
    match name {
        "sqrt" => Some(arg.sqrt()),
        "abs" => Some(arg.abs()),
        "floor" => Some(arg.floor()),
        "ceil" => Some(arg.ceil()),
        "round" => Some(arg.round()),
        "ln" | "log" => Some(arg.ln()),
        "log10" => Some(arg.log10()),
        "exp" => Some(arg.exp()),
        "sin" => Some(arg.sin()),
        "cos" => Some(arg.cos()),
        "tan" => Some(arg.tan()),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arithmetic() {
        assert_eq!(eval("(2 + 3) * 4"), Some(20.0));
        assert_eq!(eval("2 ^ 3"), Some(8.0));
        assert_eq!(eval("10 % 3"), Some(1.0));
        assert_eq!(eval("sqrt(16)"), Some(4.0));
        assert_eq!(eval("1 / 0"), None);
        assert_eq!(eval("2 + "), None);
    }
}
