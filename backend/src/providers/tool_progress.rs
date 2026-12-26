//! Non-executable previews of tool *input* being streamed by a provider.
//! Every permitted tool can announce its name before it has arguments. Only
//! allowlisted, bounded display fields and measured line counts may follow.
//! Never execute a partial call, copy a file body, or reparse a growing string.
use super::traits::StreamEvent;

#[derive(Debug, Default, PartialEq, Clone, Copy)]
pub(super) enum Field {
    #[default]
    Other,
    Key,
    File,
    Body,
    Query,
    Command,
}

impl Field {
    /// Native JSON and DSML use the same narrow set of display fields.
    pub(super) fn for_tool(name: &str, key: &str) -> Self {
        match key {
            "name" | "path" | "file_path" | "filepath" | "filename" | "target_file" | "rel"
            | "file"
                if has_file(name) =>
            {
                Self::File
            }
            "content" | "replace" if is_file_write(name) => Self::Body,
            "query" if name == "web_search" => Self::Query,
            "command" | "cmd" | "shell_command" if name == "run_command" => Self::Command,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Default, PartialEq, Clone)]
struct Labels {
    file: Option<String>,
    query: Option<String>,
    command: Option<String>,
}

#[derive(Debug)]
struct Report {
    name: String,
    id: Option<String>,
    labels: Labels,
    lines: Option<usize>,
}

#[derive(Debug, Default)]
pub(crate) struct Progress {
    offset: usize,
    depth: usize,
    key_next: bool,
    field: Field,
    start: Option<usize>,
    escape: bool,
    unicode: Option<(u8, u16)>,
    labels: Labels,
    breaks: usize,
    trailing: bool,
    after_cr: bool,
    body: bool,
    reported: Option<Report>,
}

fn has_file(name: &str) -> bool {
    is_file_write(name)
        || matches!(
            name,
            "read_document"
                | "read_artifact"
                | "list_artifact_sections"
                | "view_artifact_section"
                | "read_project_file"
                | "read_project_file_page"
                | "delete_file"
                | "make_dir"
        )
}

fn is_file_write(name: &str) -> bool {
    matches!(
        name,
        "create_artifact"
            | "edit_artifact"
            | "edit_artifact_section"
            | "create_document"
            | "edit_document"
            | "create_file"
            | "edit_file"
    )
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

    fn scan(&mut self, name: &str, args: &str) {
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
                        self.field = Field::for_tool(name, &args[start..i]);
                    } else if matches!(field, Field::File | Field::Query | Field::Command)
                        && i - start <= 1024
                    {
                        if let Ok(value) = serde_json::from_str::<String>(&args[start - 1..=i]) {
                            self.raw_label(field, &value);
                        }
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

    pub(crate) fn update(
        &mut self,
        index: usize,
        id: &str,
        name: &str,
        args: &str,
    ) -> Option<StreamEvent> {
        if name.is_empty() || name.len() > 96 {
            return None;
        }
        if has_file(name) || matches!(name, "web_search" | "run_command") {
            // A provider can announce the function long before the first argument.
            if args.len() < self.offset || self.reported.as_ref().is_some_and(|r| r.name != name) {
                *self = Self::default();
            }
            self.scan(name, args);
        }
        self.report(index, id, name)
    }

    pub(super) fn raw_body(&mut self, text: &str) {
        self.body = true;
        for byte in text.bytes() {
            self.decoded(byte.into());
        }
    }

    pub(super) fn raw_label(&mut self, field: Field, value: &str) {
        if value.len() > 1024 || value.contains(char::is_control) {
            return;
        }
        let value = value.trim();
        if value.is_empty()
            || value
                .get(..5)
                .is_some_and(|p| p.eq_ignore_ascii_case("data:"))
        {
            return;
        }
        match field {
            Field::File if value.len() <= 512 => {
                self.labels.file = Some(value.chars().take(128).collect())
            }
            Field::Query if value.len() <= 200 => {
                self.labels.query = Some(crate::tools::errors::truncate_chars(value, 119))
            }
            Field::Command => {
                self.labels.command = Some(crate::tools::errors::truncate_chars(value, 99))
            }
            _ => (),
        }
    }

    pub(super) fn report(&mut self, index: usize, id: &str, name: &str) -> Option<StreamEvent> {
        if name.is_empty() || name.len() > 96 {
            return None;
        }
        let lines = self
            .body
            .then_some(self.breaks + usize::from(self.trailing));
        let id =
            (!id.is_empty() && id.len() <= 256 && !id.contains(char::is_control)).then_some(id);
        if self.reported.as_ref().is_some_and(|r| {
            r.name == name && r.id.as_deref() == id && r.labels == self.labels && r.lines == lines
        }) {
            return None;
        }
        self.reported = Some(Report {
            name: name.to_owned(),
            id: id.map(str::to_owned),
            labels: self.labels.clone(),
            lines,
        });
        Some(StreamEvent::ToolProgress {
            index,
            id: id.map(str::to_owned),
            name: name.into(),
            file: self.labels.file.clone(),
            lines,
            query: self.labels.query.clone(),
            command: self.labels.command.clone(),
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
            if let Some(StreamEvent::ToolProgress { file, lines: Some(lines), .. }) = p.update(2, "test", "edit_file", &args) {
                assert_eq!(file.as_deref(), Some("src/café.ts"));
                updates.push(lines);
            }
        }
        assert_eq!(updates, (0..=9).collect::<Vec<_>>());
        assert!(p.update(2, "test", "edit_file", &args).is_none());
    }

    #[test]
    fn progress_announces_names_before_arguments_and_only_exposes_public_fields() {
        for name in [
            "create_task_plan",
            "mcp_request",
            "generate_image",
            "personal_memory",
            "delegate_to_agent",
            "run_python",
            "date_time",
        ] {
            let mut p = Progress::default();
            assert!(
                matches!(p.update(1, "call", name, ""), Some(StreamEvent::ToolProgress { index: 1, id: Some(id), name: tool, file: None, lines: None, query: None, command: None }) if id == "call" && tool == name)
            );
            assert!(p
                .update(
                    1,
                    "call",
                    name,
                    r#"{"name":"secret","content":"hidden","query":"private","command":"private"}"#
                )
                .is_none());
        }
        let mut search = Progress::default();
        assert!(matches!(
            search.update(
                0,
                "",
                "web_search",
                r#"{"nested":{"query":"private"},"query":"public"#
            ),
            Some(StreamEvent::ToolProgress {
                id: None,
                query: None,
                ..
            })
        ));
        assert!(
            matches!(search.update(0, "abc", "web_search", r#"{"nested":{"query":"private"},"query":"public","content":"X"}"#),
            Some(StreamEvent::ToolProgress { id: Some(id), query: Some(q), file: None, lines: None, command: None, .. }) if q == "public" && id == "abc")
        );
        assert!(
            matches!(Progress::default().update(1, "x", "read_project_file", r#"{"file_path":"src/main.rs","content":"private"}"#),
            Some(StreamEvent::ToolProgress { file: Some(f), lines: None, .. }) if f == "src/main.rs")
        );
        assert!(
            matches!(Progress::default().update(1, "x", "run_command", r#"{"command":"npm test"}"#),
            Some(StreamEvent::ToolProgress { command: Some(c), .. }) if c == "npm test")
        );
        for value in ["data:text/plain,secret", "first\nsecond", &"x".repeat(1025)] {
            let args = serde_json::json!({ "command": value }).to_string();
            assert!(matches!(
                Progress::default().update(1, "x", "run_command", &args),
                Some(StreamEvent::ToolProgress { command: None, .. })
            ));
        }
    }

    #[test]
    fn never_shares_non_file_inputs() {
        let mut p = Progress::default();
        assert!(matches!(
            p.update(
                0,
                "test",
                "web_search",
                r#"{"name":"private","content":"secret"}"#
            ),
            Some(StreamEvent::ToolProgress {
                file: None,
                lines: None,
                ..
            })
        ));
    }
}
