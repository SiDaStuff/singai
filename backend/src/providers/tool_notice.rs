//! Some relays stream assistant text but buffer native function arguments until
//! the end of a response. An optional leading notice can start the same live
//! row earlier. Public focus lines use the same reserved syntax, even on a
//! text answer. Neither kind constructs a call, changes arguments or grants access.
use futures::{Stream, StreamExt};

use super::tool_progress::{Field, Progress};
use super::traits::{ChatRequest, ChatRole, FinishReason, StreamEvent};

const TOOL: &str = "[[sing:";
const FOCUS: &str = "[[focus:";
const PREFIXES: [&str; 2] = [TOOL, FOCUS];
const MAX_TOPICS: usize = 8;
const MAX_HEADER: usize = 256;
const MAX_NOTICES: usize = 32;
const FOCUS_GUIDE: &str = concat!(
    "\nLive progress: For substantial work, send [[focus:TOPIC]] on its own line as your first output. Update it promptly when the task changes, including between tool calls. ",
    "Replace TOPIC with a short public activity label in the reply language, such as Checking the page layout. ",
    "Describe current work only. Omit reasoning, private data, names, code, and commands. Skip simple replies and repeated updates. Never send progress alone. ",
);
const TOOL_GUIDE: &str = concat!(
    "\nTool streaming: Before native calls, send one [[sing:TOOL]] line per call in order, using the exact tool name. Keep notices separate from answer prose. ",
    "For file tools use [[sing:TOOL|FILENAME]] with only the relative filename. Immediately issue the actual native calls in the SAME response. ",
    "Put name or path first and content or replace last in file arguments. Omit notices if mixed text and calls are unsupported. Never send a notice alone or in a final answer."
);

struct Notice {
    name: String,
    file: Option<String>,
    source: Option<usize>,
    id: Option<String>,
}

// Track Markdown delimiters across reads so code samples stay literal.
#[derive(Default)]
struct CodeSpans {
    open: Option<(u8, usize)>,
    run: Option<(u8, usize)>,
}

impl CodeSpans {
    fn next_marker(&mut self, text: &str) -> usize {
        for (i, b) in text.bytes().enumerate() {
            if let Some((ch, n)) = self.run {
                if b == ch {
                    self.run = Some((ch, n + 1));
                    continue;
                }
                self.run = None;
                match self.open {
                    Some((c, size)) if c == ch && (n == size || (size >= 3 && n >= size)) => {
                        self.open = None
                    }
                    None if ch == b'`' || n >= 3 => self.open = Some((ch, n)),
                    _ => {}
                }
            }
            if matches!(b, b'`' | b'~') {
                self.run = Some((b, 1));
            } else if b == b'\n' && matches!(self.open, Some((_, 1 | 2))) {
                self.open = None;
            } else if b == b'[' && self.open.is_none() {
                let tail = &text[i..];
                if PREFIXES
                    .iter()
                    .any(|p| tail.starts_with(p) || p.starts_with(tail))
                {
                    return i;
                }
            }
        }
        text.len()
    }
}

#[derive(Default)]
pub(super) struct Notices {
    permitted: Vec<String>,
    pending: String,
    slots: Vec<Notice>,
    seen_notice: bool,
    in_prose: bool,
    code: CodeSpans,
    skipping_header: bool,
    topics: Vec<String>,
    has_summary: bool,
    last_was_focus: bool,
}

impl Notices {
    pub(super) fn for_request(request: &mut ChatRequest) -> Option<Self> {
        if !request.public_progress {
            return None;
        }
        let tools = request.tools.as_deref().unwrap_or_default();
        let system = request
            .messages
            .iter_mut()
            .find(|m| m.role == ChatRole::System)?;
        system.content.push_str(FOCUS_GUIDE);
        if !tools.is_empty() {
            system.content.push_str(TOOL_GUIDE);
        }
        Some(Self {
            permitted: tools.iter().map(|t| t.name.clone()).collect(),
            ..Self::default()
        })
    }

    // Both adapters emit dense, zero-based indexes. Keep the temporary notice
    // indexes separate. The chat layer assigns compact, client-facing indexes.
    fn index(position: usize) -> usize {
        usize::MAX - position
    }

    // A model-authored public checkpoint is plain display text. Never decode
    // tool arguments, links, markup, commands or private reasoning as a topic.
    fn focus(&mut self, text: &str) -> Option<StreamEvent> {
        if self.topics.len() >= MAX_TOPICS
            || text.chars().count() > 96
            || !text.chars().any(char::is_alphabetic)
            || !text
                .chars()
                .all(|c| c.is_alphanumeric() || " .,:()!?+%-–—’'&，、。！？：（）".contains(c))
        {
            return None;
        }
        let topic = text.split_whitespace().collect::<Vec<_>>().join(" ");
        if topic == "TOPIC"
            || topic.contains("://")
            || topic.contains("www.")
            || self
                .topics
                .iter()
                .any(|old| old.eq_ignore_ascii_case(&topic))
        {
            return None;
        }
        let separator = if self.has_summary { "\n\n" } else { "" };
        self.has_summary = true;
        self.last_was_focus = true;
        let event = StreamEvent::Thinking(format!("{separator}{topic}"));
        self.topics.push(topic);
        Some(event)
    }

    fn scan(&mut self, mut text: String) -> Vec<StreamEvent> {
        if !self.pending.is_empty() {
            self.pending.push_str(&text);
            text = std::mem::take(&mut self.pending);
        }
        let mut events = Vec::new();
        let mut rest = text.as_str();
        loop {
            if self.skipping_header {
                // Ignore an oversized control line without retaining its body
                // or letting it spill into the answer on the next network read.
                let close = rest.find("]]");
                let newline = rest.find(['\r', '\n']);
                let Some(end) = close.into_iter().chain(newline).min() else {
                    if rest.ends_with(']') {
                        self.pending.push(']');
                    }
                    break;
                };
                rest = &rest[end + if close == Some(end) { 2 } else { 1 }..];
                self.skipping_header = false;
                continue;
            }
            if self.seen_notice && !self.in_prose {
                rest = rest.trim_start_matches(['\r', '\n']);
            }
            if rest.is_empty() {
                break;
            }
            // A relay may send a blank line or indentation as its own delta.
            // Only consume that whitespace when a complete marker follows.
            let candidate = if self.in_prose {
                rest
            } else {
                rest.trim_start()
            };
            if !self.in_prose
                && rest.len() < MAX_HEADER
                && PREFIXES.iter().any(|p| p.starts_with(candidate))
            {
                self.pending.push_str(rest);
                break;
            }
            let len = self.code.next_marker(rest);
            if len > 0 && (self.in_prose || !rest[..len].trim().is_empty() || len == rest.len()) {
                self.in_prose = true;
                events.push(StreamEvent::Delta(rest[..len].to_owned()));
                rest = &rest[len..];
                continue;
            }
            let Some(prefix) = PREFIXES.into_iter().find(|p| candidate.starts_with(p)) else {
                self.pending.push_str(rest);
                break;
            };
            self.seen_notice = true;
            rest = candidate;
            let bytes = &rest.as_bytes()[..rest.len().min(MAX_HEADER)];
            let Some(end) = bytes
                .windows(2)
                .position(|w| w == b"]]")
                .filter(|end| !rest[..*end].contains(['\r', '\n']))
            else {
                if rest.len() < MAX_HEADER && !rest.contains(['\r', '\n']) {
                    self.pending.push_str(rest);
                    break;
                }
                self.skipping_header = true;
                continue;
            };
            let header = &rest[prefix.len()..end];
            rest = &rest[end + 2..];
            if prefix == FOCUS {
                if let Some(topic) = self.focus(header) {
                    events.push(topic);
                }
                continue;
            }
            let (name, file) = header.split_once('|').unwrap_or((header, ""));
            let name = name.trim();
            if self.slots.len() >= MAX_NOTICES || !self.permitted.iter().any(|t| t == name) {
                continue;
            }
            let mut progress = Progress::default();
            if Field::for_tool(name, "path") == Field::File {
                progress.raw_label(Field::File, file);
            }
            let Some(event) = progress.report(Self::index(self.slots.len()), "", name) else {
                continue;
            };
            if let StreamEvent::ToolProgress { ref file, .. } = event {
                self.slots.push(Notice {
                    name: name.to_owned(),
                    file: file.clone(),
                    source: None,
                    id: None,
                });
                events.push(event);
            }
        }
        events
    }

    fn bind(&mut self, event: &mut StreamEvent) {
        let StreamEvent::ToolProgress {
            index,
            name,
            id,
            file,
            ..
        } = event
        else {
            return;
        };
        let matching = |n: &Notice| n.name == *name && n.source.is_none();
        let position = self
            .slots
            .iter()
            .position(|n| {
                n.source == Some(*index) && n.name == *name && (n.id.is_none() || n.id == *id)
            })
            .or_else(|| {
                self.slots
                    .iter()
                    .position(|n| matching(n) && file.is_some() && n.file == *file)
            })
            .or_else(|| self.slots.iter().position(matching));
        if let Some(position) = position {
            let notice = &mut self.slots[position];
            notice.source = Some(*index);
            if notice.id.is_none() {
                notice.id.clone_from(id);
            }
            *index = Self::index(position);
        }
    }

    pub(super) fn observe(
        self,
        input: impl Stream<Item = anyhow::Result<StreamEvent>> + Send,
    ) -> impl Stream<Item = anyhow::Result<StreamEvent>> + Send {
        async_stream::try_stream! {
            futures::pin_mut!(input);
            let mut notices = self;
            let mut has_output = false;
            while let Some(item) = input.next().await {
                let mut event = item?;
                if let StreamEvent::Delta(text) = event {
                    for part in notices.scan(text) {
                        if let StreamEvent::Delta(ref text) = part { has_output |= !text.trim().is_empty(); }
                        yield part;
                    }
                    continue;
                }
                match &mut event {
                    StreamEvent::Thinking(text) if !text.is_empty() => {
                        if notices.last_was_focus && !text.starts_with("\n\n") {
                            text.insert_str(0, "\n\n");
                        }
                        notices.has_summary = true;
                        notices.last_was_focus = false;
                    }
                    StreamEvent::ToolProgress { .. } => notices.bind(&mut event),
                    StreamEvent::ToolCall(_) => has_output = true,
                    StreamEvent::Done { finish_reason, .. } => {
                        let incomplete_header = notices.skipping_header || PREFIXES.iter().any(|p| notices.pending.trim_start().starts_with(p));
                        if !notices.pending.is_empty() && !incomplete_header && !(notices.seen_notice && notices.pending.trim().is_empty()) {
                            has_output = true;
                            yield StreamEvent::Delta(std::mem::take(&mut notices.pending));
                        }
                        // A header alone is never an answer. Reuse the
                        // existing bounded empty-interruption recovery path.
                        if !has_output && (notices.seen_notice || incomplete_header) {
                            *finish_reason = FinishReason::Incomplete;
                        }
                    }
                    _ => {}
                }
                yield event;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::traits::ProviderToolCall;
    use futures::{stream, TryStreamExt};

    fn observe(events: Vec<StreamEvent>) -> impl Stream<Item = anyhow::Result<StreamEvent>> {
        Notices {
            permitted: vec!["create_artifact".into(), "web_search".into()],
            ..Default::default()
        }
        .observe(stream::iter(events.into_iter().map(Ok)))
    }

    fn done() -> StreamEvent {
        StreamEvent::Done {
            input_tokens: None,
            output_tokens: None,
            reasoning_tokens: None,
            cached_input_tokens: None,
            finish_reason: FinishReason::Stop,
        }
    }

    #[tokio::test]
    async fn focus_updates_are_public_paragraphs_and_do_not_consume_tool_slots() {
        let mut input = vec![StreamEvent::ThinkingStarted];
        input.extend("[[focus:Checking  3 routes]]\r\n[[focus:Checking 3 routes]]\n[[focus:Vérification des horaires]]\n[[sing:web_search]]\n"
            .chars().map(|c| StreamEvent::Delta(c.to_string())));
        input.extend([
            StreamEvent::Thinking("Cross-checking".into()),
            StreamEvent::Thinking(" dates".into()),
            StreamEvent::Delta("[[focus:Comparing schedules]]\nAnswer".into()),
            done(),
        ]);
        let out = observe(input).try_collect::<Vec<_>>().await.unwrap();
        assert!(matches!(out.as_slice(), [
            StreamEvent::ThinkingStarted,
            StreamEvent::Thinking(first), StreamEvent::Thinking(second),
            StreamEvent::ToolProgress { index, name, .. },
            StreamEvent::Thinking(third), StreamEvent::Thinking(suffix),
            StreamEvent::Thinking(fourth), StreamEvent::Delta(answer),
            StreamEvent::Done { finish_reason: FinishReason::Stop, .. }
        ] if first == "Checking 3 routes" && second == "\n\nVérification des horaires"
            && *index == Notices::index(0) && name == "web_search"
            && third == "\n\nCross-checking" && suffix == " dates"
            && fourth == "\n\nComparing schedules" && answer == "Answer"));
    }

    #[tokio::test]
    async fn invalid_or_oversized_focus_cannot_spill_into_the_answer() {
        let out = observe(vec![
            StreamEvent::Delta(
                "[[focus:TOPIC]]\n[[focus:https://example.test]]\n[[focus:<b>code</b>]]".into(),
            ),
            StreamEvent::Delta(format!("[[focus:{}]", "x".repeat(MAX_HEADER))),
            StreamEvent::Delta(
                "]\n[[focus:unterminated\nAnswer with literal `[[focus:example]]`".into(),
            ),
            done(),
        ])
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
        assert!(
            matches!(out.as_slice(), [StreamEvent::Delta(answer), StreamEvent::Done { finish_reason: FinishReason::Stop, .. }]
            if answer == "Answer with literal `[[focus:example]]`")
        );
    }

    #[tokio::test]
    async fn focus_only_is_never_a_successful_response() {
        let out = observe(vec![
            StreamEvent::Delta("[[focus:Checking dates]]".into()),
            done(),
        ])
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
        assert!(matches!(
            out.as_slice(),
            [
                StreamEvent::Thinking(_),
                StreamEvent::Done {
                    finish_reason: FinishReason::Incomplete,
                    ..
                }
            ]
        ));
    }

    #[tokio::test]
    async fn early_filename_and_real_counts_share_one_slot_until_the_actual_call() {
        let mut events = vec![StreamEvent::ThinkingStarted];
        events.extend(
            "\n  [[sing:create_artifact|café.html]]\r\n "
                .chars()
                .map(|c| StreamEvent::Delta(c.to_string())),
        );
        let mut progress = Progress::default();
        let mut args = r#"{"name":"café.html","content":""#.to_owned();
        for n in 1..=354 {
            args.push_str("<div/>\\n");
            if matches!(n, 8 | 9 | 354) {
                events.push(
                    progress
                        .update(3, "real", "create_artifact", &args)
                        .unwrap(),
                );
            }
        }
        args.push_str("\"}");
        let call = ProviderToolCall {
            id: "real".into(),
            name: "create_artifact".into(),
            arguments: args,
        };
        events.extend([StreamEvent::ToolCall(call.clone()), done()]);
        let out = observe(events).try_collect::<Vec<_>>().await.unwrap();
        assert_eq!(out.len(), 7);
        assert!(matches!(out[0], StreamEvent::ThinkingStarted));
        for (event, count) in out[1..5].iter().zip([None, Some(8), Some(9), Some(354)]) {
            let StreamEvent::ToolProgress {
                index,
                id,
                file,
                lines,
                ..
            } = event
            else {
                panic!()
            };
            assert_eq!(*index, Notices::index(0));
            assert_eq!(id.as_deref(), count.map(|_| "real"));
            assert_eq!(file.as_deref(), Some("café.html"));
            assert_eq!(*lines, count);
        }
        assert!(matches!(&out[5], StreamEvent::ToolCall(actual) if actual == &call));
    }

    #[tokio::test]
    async fn parallel_notices_follow_native_slots_and_late_ids() {
        let preview = |slot, id, file| {
            Progress::default()
                .update(
                    slot,
                    id,
                    "create_artifact",
                    &serde_json::json!({"name":file}).to_string(),
                )
                .unwrap()
        };
        let out = observe(vec![
            StreamEvent::Delta(
                "  [[sing:create_artifact|a.rs]]\n  [[sing:create_artifact|b.rs]]".into(),
            ),
            preview(0, "", "b.rs"),
            preview(1, "a", "a.rs"),
            preview(0, "b", "b.rs"),
            done(),
        ])
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
        let indexes = out
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolProgress { index, .. } => Some(*index),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(indexes, [0, 1, 1, 0, 1].map(Notices::index));
    }

    #[tokio::test]
    async fn notices_never_execute_and_cannot_expose_other_fields() {
        let out = observe(vec![
            StreamEvent::Delta("[[sing:unknown]]\n[[sing:web_search|private]]\n".into()),
            done(),
        ])
        .try_collect::<Vec<_>>()
        .await
        .unwrap();
        assert!(matches!(out.as_slice(), [
            StreamEvent::ToolProgress { name, file: None, query: None, command: None, lines: None, .. },
            StreamEvent::Done { finish_reason: FinishReason::Incomplete, .. }
        ] if name == "web_search"));
    }

    #[tokio::test]
    async fn notices_after_prose_never_reach_the_answer_or_execute() {
        let reply = "I’ll make an offline game. [[sing:create_artifact|block-grove.html]]";
        for split in reply.char_indices().map(|(i, _)| i).chain([reply.len()]) {
            let out = observe(vec![
                StreamEvent::Delta(reply[..split].into()),
                StreamEvent::Delta(reply[split..].into()),
                StreamEvent::Delta("More text.[[focus:Testing controls]]".into()),
                StreamEvent::Delta("[[sing:web_search|incomplete".into()),
                done(),
            ])
            .try_collect::<Vec<_>>()
            .await
            .unwrap();
            let mut answer = String::new();
            let mut previews = 0;
            let mut topics = 0;
            for part in out {
                match part {
                    StreamEvent::Delta(t) => answer.push_str(&t),
                    StreamEvent::ToolProgress { name, file, .. } => {
                        assert_eq!(name, "create_artifact");
                        assert_eq!(file.as_deref(), Some("block-grove.html"));
                        previews += 1;
                    }
                    StreamEvent::Thinking(t) if t == "Testing controls" => topics += 1,
                    StreamEvent::Done {
                        finish_reason: FinishReason::Stop,
                        ..
                    } => {}
                    _ => panic!("unexpected event"),
                }
            }
            assert_eq!((previews, topics), (1, 1));
            assert_eq!(answer, "I’ll make an offline game. More text.");
        }
    }

    #[tokio::test]
    async fn preserves_ordinary_text_code_and_partial_brackets() {
        for text in [
            "[",
            "[[si",
            "[[1, 2]]",
            "\n   [Ordinary link](#link)",
            "   indented text",
            "```\n[[sing:web_search]]\n```",
            "Here's an example\n`[[sing:web_search]]`",
            "~~~text\n[[focus:Checking]]\n~~~",
        ] {
            let mut events: Vec<_> = text
                .chars()
                .map(|c| StreamEvent::Delta(c.to_string()))
                .collect();
            events.push(done());
            let out = observe(events).try_collect::<Vec<_>>().await.unwrap();
            let visible: String = out
                .into_iter()
                .map(|e| match e {
                    StreamEvent::Delta(t) => t,
                    StreamEvent::Done {
                        finish_reason: FinishReason::Stop,
                        ..
                    } => String::new(),
                    _ => panic!("unexpected event"),
                })
                .collect();
            assert_eq!(visible, text);
        }
    }
}
