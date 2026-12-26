//! Non-executable previews of tool *input* being streamed by a provider.
//! Only top-level filename and line counts leave this scanner. Never build or
//! execute a partial tool call, copy the file body, or reparse a growing string.
use super::traits::StreamEvent;

#[derive(Debug, Default, PartialEq, Clone, Copy)]
enum Field {
    #[default]
    Other,
    Key,
    File,
    Body,
}

#[derive(Debug, Default)]
pub(super) struct Progress {
    offset: usize,
    depth: usize,
    key_next: bool,
    field: Field,
    start: Option<usize>,
    escape: bool,
    unicode: Option<(u8, u16)>,
    file: Option<String>,
    breaks: usize,
    trailing: bool,
    after_cr: bool,
    body: bool,
    reported: Option<(String, Option<String>, Option<usize>)>,
}

impl Progress {
    fn decoded(&mut self, c: u16) {
        if c == 13 || c == 10 {
            if c != 10 || !self.after_cr {
                self.breaks += 1;
            }
            self.trailing = false;
        } else {
            self.trailing = true;
        }
        self.after_cr = c == 13;
    }

    fn scan(&mut self, args: &str) {
        for (i, &byte) in args.as_bytes().iter().enumerate().skip(self.offset) {
            if let Some(start) = self.start {
                if let Some((n, partial)) = self.unicode {
                    let code = (partial << 4) | (byte as char).to_digit(16).unwrap_or(0) as u16;
                    if n == 3 {
                        self.unicode = None;
                        self.decoded(code);
                    } else {
                        self.unicode = Some((n + 1, code));
                    }
                } else if self.escape {
                    self.escape = false;
                    if self.field == Field::Body {
                        match byte {
                            b'u' => self.unicode = Some((0, 0)),
                            b'n' => self.decoded(10),
                            b'r' => self.decoded(13),
                            _ => self.decoded(byte as u16),
                        }
                    }
                } else if byte == b'\\' {
                    self.escape = true;
                } else if byte == b'"' {
                    self.start = None;
                    let field = std::mem::take(&mut self.field);
                    if field == Field::Key && i - start <= 32 {
                        self.field = match &args[start..i] {
                            "name" | "path" => Field::File,
                            "content" | "replace" => Field::Body,
                            _ => Field::Other,
                        };
                    } else if field == Field::File && i - start <= 512 {
                        self.file = serde_json::from_str::<String>(&args[start - 1..=i])
                            .ok()
                            .filter(|s| !s.trim().is_empty() && !s.contains(char::is_control))
                            .map(|s| s.chars().take(128).collect());
                    }
                } else if self.field == Field::Body {
                    self.decoded(byte as u16);
                }
                continue;
            }
            match byte {
                b'{' | b'[' => {
                    self.depth += 1;
                    self.key_next = self.depth == 1;
                    self.field = Field::Other;
                }
                b'}' | b']' => self.depth = self.depth.saturating_sub(1),
                b',' if self.depth == 1 => {
                    self.key_next = true;
                    self.field = Field::Other;
                }
                b'"' => {
                    if self.key_next {
                        self.field = Field::Key;
                        self.key_next = false;
                    }
                    if self.field == Field::Body {
                        self.body = true;
                    }
                    self.start = Some(i + 1);
                }
                _ => (),
            }
        }
        self.offset = args.len();
    }

    pub(super) fn update(&mut self, index: usize, name: &str, args: &str) -> Option<StreamEvent> {
        if name.is_empty() || name.len() > 96 || args.is_empty() || name == "activate_capabilities"
        {
            return None;
        }
        if matches!(
            name,
            "create_artifact"
                | "edit_artifact"
                | "edit_artifact_section"
                | "create_document"
                | "edit_document"
                | "create_file"
                | "edit_file"
        ) {
            self.scan(args);
        }
        let lines = self
            .body
            .then_some(self.breaks + usize::from(self.trailing));
        if self
            .reported
            .as_ref()
            .is_some_and(|(n, f, l)| n == name && f == &self.file && *l == lines)
        {
            return None;
        }
        self.reported = Some((name.to_owned(), self.file.clone(), lines));
        Some(StreamEvent::ToolProgress {
            index,
            name: name.into(),
            file: self.file.clone(),
            lines,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_edit_counts_replacements_only() {
        let mut p = Progress::default();
        let mut args = String::new();
        let mut updates = Vec::new();
        for ch in r#"{"path":"src/café.ts","search":"old\nold\nold", "more":{"content":"no\nno"}, "replace":"a\r\nb\\n\nc\u000ad\ne\nf\ng\nh\ni\n"}"#.chars() {
            args.push(ch);
            if let Some(StreamEvent::ToolProgress { file, lines: Some(lines), .. }) = p.update(2, "edit_file", &args) {
                assert_eq!(file.as_deref(), Some("src/café.ts"));
                updates.push(lines);
            }
        }
        assert_eq!(updates, (0..=9).collect::<Vec<_>>());
        assert!(p.update(2, "edit_file", &args).is_none());
    }

    #[test]
    fn never_shares_non_file_inputs() {
        let mut p = Progress::default();
        assert!(matches!(
            p.update(0, "web_search", r#"{"name":"private","content":"secret"}"#),
            Some(StreamEvent::ToolProgress {
                file: None,
                lines: None,
                ..
            })
        ));
    }
}
