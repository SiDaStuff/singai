//! The mock provider.
//!
//! This provider simulates a streaming chat model well enough to exercise the
//! entire interface: it streams a plausible, deterministic-ish response token by
//! token and reports fake usage. It exists **only** for local development and
//! testing. The constructor refuses to run in a production environment, and the
//! router layer refuses to select it unless development is explicitly enabled.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures::stream::BoxStream;
use futures::Stream;

use super::traits::*;

const NAME: &str = "mock";

pub struct MockProvider {
    /// When false, availability reports NotConfigured.
    enabled: bool,
}

impl MockProvider {
    /// `enabled` must be true only when the app runs in development.
    pub fn new(enabled: bool) -> Self {
        MockProvider { enabled }
    }
}

#[async_trait]
impl Provider for MockProvider {
    fn name(&self) -> &str {
        NAME
    }

    async fn models(&self) -> anyhow::Result<Vec<ModelInfo>> {
        Ok(vec![ModelInfo {
            provider: NAME.to_string(),
            model_identifier: "mock/auto".into(),
            display_name: "Mock Assistant (dev)".into(),
            supports_streaming: true,
            capabilities: vec!["chat".into(), "streaming".into()],
        }])
    }

    fn availability(&self) -> ProviderAvailability {
        if self.enabled {
            ProviderAvailability {
                status: ProviderStatus::Configured,
                message: "Mock provider enabled (development only)".into(),
            }
        } else {
            ProviderAvailability {
                status: ProviderStatus::NotConfigured,
                message: "Mock provider is disabled outside development".into(),
            }
        }
    }

    async fn complete(&self, request: ChatRequest) -> anyhow::Result<ChatCompletion> {
        let content = build_reply(&request);
        let input = estimate_tokens(&request);
        let output = estimate_tokens_only(&content);
        Ok(ChatCompletion {
            content,
            input_tokens: Some(input),
            output_tokens: Some(output),
            reasoning_tokens: None,
            cached_input_tokens: None,
        })
    }

    async fn stream(
        &self,
        request: ChatRequest,
        cancellation: tokio::sync::watch::Receiver<bool>,
    ) -> anyhow::Result<BoxStream<'static, anyhow::Result<StreamEvent>>> {
        let provider_failure = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("providerfailtest"));
        if provider_failure {
            let stream = async_stream::stream! {
                yield Err(anyhow::anyhow!("deterministic mock provider failure"));
            };
            return Ok(Box::pin(stream));
        }
        let thinking = build_thinking(&request, request.think_more);
        let input_tokens = estimate_tokens(&request);
        let reply = build_reply(&request);
        let tool_calls = decide_tool_calls(&request);
        // "emptytest" sentinel: simulate a provider that finishes its turn without
        // producing ANY user-facing content or tool work (the empty-completion bug:
        // a blank "success" bubble). Yoiled so the backend can reject it via the
        // distinct `empty` terminal instead of emitting a successful empty done.
        let empty_turn = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("emptytest"));
        // "trailtask" sentinel: reproduce a real model that streams its complete
        // answer and THEN proposes a local task tool in the same pass -- the exact
        // shape that previously left the generating indicator active after the
        // user saw a finished answer (the turn only terminalized after the
        // browser round-trip). Used to assert the fix below.
        let trail_text = request
            .messages
            .iter()
            .rev()
            .find(|m| m.role == ChatRole::User)
            .map(|m| {
                let text = m.content.to_lowercase();
                text.contains("trailtask") && !text.contains("plantest")
            })
            .unwrap_or(false);
        // "length-test" sentinel: simulate an output-limit truncation so the
        // Continue-generating flow can be exercised end-to-end with the mock.
        let length_limited = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("length-test"));
        // "ultratest" sentinel: simulate a model that, when asked to verify or
        // review its answer, RESTATES the whole answer. Exercises the ULTRA
        // pipeline's single-final-answer contract (no repeated copies).
        let ultra_restate = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("ultratest"));
        // "nudgetest" sentinel: reproduce the duplicate-answer bug. The first pass
        // emits a short, unfinished intro (which triggers the completion nudge);
        // the nudged pass emits the complete answer. A regression that APPENDS the
        // nudged pass instead of replacing it prints both.
        let nudge_test = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("nudgetest"));
        // "nudgecontinuetest" sentinel: the first pass is CUT OFF mid-sentence (no
        // terminal punctuation), so the nudged pass CONTINUES it. The answer must
        // be the two halves joined, never the second half alone (which truncated
        // the reply mid-word) and never the first half repeated.
        let continue_test = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("nudgecontinuetest"));
        let nudged = request.messages.iter().any(|m| {
            m.role == ChatRole::System
                && (m.content.contains("may still be incomplete")
                    || m.content.contains("COMPLETE final answer")
                    || m.content.contains("You have not called end_turn yet")
                    || m.content
                        .contains("finished reasoning without calling a tool"))
        });
        // "thinkonly" sentinel: reason visibly but never produce an answer, so the
        // turn must terminalize as `thinking_only`, not `empty`.
        let think_only = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("thinkonly"));
        // "thinkrecover" sentinel: first pass reasons without text/tools; once the
        // backend nudges it, the second pass delivers the complete answer.
        let think_recover = request
            .messages
            .iter()
            .any(|m| m.content.to_lowercase().contains("thinkrecover"));
        let finish_reason = if length_limited {
            crate::providers::traits::FinishReason::Length
        } else {
            crate::providers::traits::FinishReason::Stop
        };

        // A nudged pass must not re-propose the tool (it would loop).
        let mut tool_calls = if nudged { Vec::new() } else { tool_calls };
        // Model-declared finality: a sentinel that delivers its COMPLETE final
        // answer (a nudged pass that wrote the real answer, or a think_recover
        // completion) ends the turn explicitly via the exclusive `end_turn` tool.
        // Without this, the loop would keep nudging (the model never says it is
        // done), spinning to the no-progress cap instead of terminating on the
        // model's own signal.
        let delivered_final = nudged
            && (nudge_test
                || continue_test
                || think_recover
                || request
                    .messages
                    .iter()
                    .any(|m| m.content.to_lowercase().contains("stalktest")));
        if delivered_final {
            tool_calls.push(ProviderToolCall {
                id: "call_mock_end_turn_delivered".into(),
                name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                arguments: "{}".to_string(),
            });
        }
        let stream = stream_reply(
            if empty_turn || think_only || (think_recover && !nudged) {
                String::new()
            } else if think_recover && nudged {
                "Recovered after thinking-only pass: here is the complete final answer.".to_string()
            } else if ultra_restate {
                ultra_answer()
            } else if nudge_test {
                if nudged {
                    // Substantive and finished, so it is accepted as the final
                    // answer instead of being nudged again.
                    "NUDGE FINAL ANSWER: the complete answer, delivered exactly once, \
                     with enough substance to be accepted as a finished response."
                        .to_string()
                } else {
                    // Ends on a period: a FINISHED thought, so the nudged pass is a
                    // restatement and must REPLACE this intro.
                    "NUDGE INTRO: let me look that up.".to_string()
                }
            } else if continue_test {
                if nudged {
                    // Joins the cut-off first half into one finished sentence.
                    " and this is the rest of the same sentence, which carries the \
                     thought through to a complete and substantive conclusion."
                        .to_string()
                } else {
                    // No terminal punctuation: a CUT-OFF thought, so the nudged pass
                    // CONTINUES it instead of replacing it.
                    "CONTINUE START: this sentence was cut off".to_string()
                }
            } else {
                reply
            },
            if empty_turn {
                String::new()
            } else if think_only || (think_recover && !nudged) {
                "Let me reason about this carefully before answering.".to_string()
            } else {
                thinking
            },
            input_tokens,
            if empty_turn { Vec::new() } else { tool_calls },
            trail_text,
            cancellation,
            finish_reason,
        );
        Ok(Box::pin(stream))
    }
}

/// Map a normalized user-message string to the single in-registry tool the mock
/// "wants" to call for it, from its sentinels. This is the only place that maps
/// sentinels â†’ tools.
fn wanted_tool(content_lower: &str) -> Option<ProviderToolCall> {
    if content_lower.contains("stalktest") {
        // "stalktest": reproduce the reported stall â€” the model runs a REAL tool
        // (here generate_image via the media capability) and then writes only a
        // long, UNFINISHED plan ("I'll build ... Step 1: generate imagery") with no
        // terminal punctuation, instead of the actual deliverable. Exercises the
        // announce-without-action guard: such a pass must NOT be accepted as the
        // final answer simply because it is long and tool work already happened.
        return Some(ProviderToolCall {
            id: "call_mock_stalk_image".into(),
            name: "generate_image".into(),
            arguments: r#"{"prompt":"a bee illustration"}"#.into(),
        });
    }
    if content_lower.contains("nudgecontinuetest") {
        // First pass only: run a real tool so the completion nudge is armed.
        return Some(ProviderToolCall {
            id: "call_mock_continue_calc".into(),
            name: "calculator".into(),
            arguments: r#"{"expression": "2 + 2"}"#.into(),
        });
    }
    if content_lower.contains("nudgetest") {
        // First pass only: run a real tool so the completion nudge is armed.
        // (The nudge only fires after actual tool work.)
        return Some(ProviderToolCall {
            id: "call_mock_nudge_calc".into(),
            name: "calculator".into(),
            arguments: r#"{"expression": "1 + 1"}"#.into(),
        });
    }
    if content_lower.contains("toolfailtest") || content_lower.contains("loop-test") {
        return Some(ProviderToolCall {
            id: "call_mock_weather_failure".into(),
            name: "weather".into(),
            arguments: r#"{}"#.into(),
        });
    }
    let has_math = content_lower
        .chars()
        .any(|c| c.is_ascii_digit() || "+-*/".contains(c))
        || content_lower.contains("math")
        || content_lower.contains("calc")
        || content_lower.contains("compute");
    if has_math {
        Some(ProviderToolCall {
            id: "call_mock_calc".into(),
            name: "calculator".into(),
            arguments: r#"{"expression": "(2 + 3) * 4"}"#.into(),
        })
    } else if content_lower.contains("askme") {
        // ask_user pause test: propose a question requiring a user decision.
        Some(ProviderToolCall {
            id: "call_mock_ask".into(),
            name: "ask_user".into(),
            arguments: r#"{"question":"Do you prefer modern or traditional?","options":["Modern","Traditional"],"allow_free_text":true}"#.into(),
        })
    } else if content_lower.contains("loop-test") {
        // Regression test: propose a weather call with EMPTY arguments, which
        // fails validation (weather requires `city`). The tool loop must still
        // terminate (budget-capped), never looping unboundedly.
        Some(ProviderToolCall {
            id: "call_mock_weather".into(),
            name: "weather".into(),
            arguments: r#"{}"#.into(),
        })
    } else if content_lower.contains("noretry") {
        // Non-retryable tool failure test: propose web_search (granted to all
        // users by migration 0007). The test seeds the per-user credit cap, so
        // `enforce_credits` fails with code "unavailable" â€” proving the loop
        // attaches the NON-RETRYABLE note to the fed-back result (the user-side
        // "web search monthly credit limit reached" duplicate-boxes bug).
        Some(ProviderToolCall {
            id: "call_mock_webquota".into(),
            name: "web_search".into(),
            arguments: r#"{"query":"sing ai release notes"}"#.into(),
        })
    } else if content_lower.contains("projectargtest") {
        Some(ProviderToolCall {
            id: "call_mock_project_args".into(),
            name: "read_project_file".into(),
            arguments: r#"{"arguments":"{\"path\":\"src/main.rs\"}"}"#.into(),
        })
    } else if content_lower.contains("projectmissingtest") {
        Some(ProviderToolCall {
            id: "call_mock_project_missing".into(),
            name: "read_project_file".into(),
            arguments: "{}".into(),
        })
    } else if content_lower.contains("searchmem") {
        // Local-data bridge test: propose a personal_memory search, which is
        // routed to the browser's IndexedDB via the client_tool_request protocol.
        Some(ProviderToolCall {
            id: "call_mock_memory".into(),
            name: "personal_memory".into(),
            arguments: r#"{"operation": "search", "query": "favorite color"}"#.into(),
        })
    } else if content_lower.contains("researchtest") {
        Some(ProviderToolCall {
            id: "call_mock_research".into(),
            name: "personal_memory".into(),
            arguments: r#"{"operation":"search","query":"benchmark source evidence"}"#.into(),
        })
    } else if content_lower.contains("websearchtest") {
        // Lazy-activation test: propose web_search, a GATED tool (the `research`
        // group). The first pass must emit activate_capabilities; the tool then
        // runs on the post-activation pass through the bridge.
        Some(ProviderToolCall {
            id: "call_mock_websearch".into(),
            name: "web_search".into(),
            arguments: r#"{"query":"sing ai release notes"}"#.into(),
        })
    } else if content_lower.contains("trailtask") {
        // Reproduce a real model proposing a local TASK tool (not a local-data one)
        // after streaming an answer in the same pass.
        Some(ProviderToolCall {
            id: "call_mock_task".into(),
            name: "create_task_plan".into(),
            arguments: serde_json::json!({
                "title": "Build a site",
                "objective": "ship a landing page",
                "tasks": [
                    { "title": "Research", "key": "k1" },
                    { "title": "Design", "key": "k2", "dependencies": ["k1"] }
                ]
            })
            .to_string(),
        })
    } else if content_lower.contains("plantest") {
        Some(ProviderToolCall {
            id: "call_mock_task".into(),
            name: "create_task_plan".into(),
            arguments: serde_json::json!({
                "title": "Benchmark site",
                "objective": "prove dependency-ordered execution",
                "tasks": [
                    { "title": "Research", "key": "k1", "completion_criteria": "Evidence gathered" },
                    { "title": "Design", "key": "k2", "dependencies": ["k1"], "completion_criteria": "Design evidence recorded" }
                ]
            })
            .to_string(),
        })
    } else if content_lower.contains("delegatetest") {
        // Subagent orchestration test: propose delegating a subtask to a
        // Researcher subagent (which runs a nested, bounded inference).
        Some(ProviderToolCall {
            id: "call_mock_delegate".into(),
            name: "delegate_to_agent".into(),
            arguments: r#"{"role":"researcher","task":"Summarize the key facts about Paris for a report."}"#.into(),
        })
    } else if content_lower.contains("subagentfailtest") {
        Some(ProviderToolCall {
            id: "call_mock_delegate_failure".into(),
            name: "delegate_to_agent".into(),
            arguments:
                r#"{"role":"plumber","task":"This deliberately invalid role must fail honestly."}"#
                    .into(),
        })
    } else {
        None
    }
}

/// The capability group that owns a tool id, if any.
fn group_for_tool(tool: &str) -> Option<&'static str> {
    crate::capabilities::GROUP_TOOLS
        .iter()
        .find(|(_, ids)| ids.contains(&tool))
        .map(|(g, _)| *g)
}

/// True if `tool` is among the currently-offered tool names.
fn is_offered(tool: &str, tools: &[crate::providers::traits::ToolSpec]) -> bool {
    tools.iter().any(|t| t.name == tool)
}

/// Decide whether the mock should propose a tool call this pass, honouring lazy
/// capability activation.
///
/// On the first user turn the mock decides which real tool its message wants. If
/// that tool is already offered (default core, e.g. calculator/weather) it is
/// proposed directly; otherwise the mock first proposes `activate_capabilities`
/// for the owning group, and on the FOLLOWING pass (activation result in hand)
/// proposes the real tool now that it is offered.
#[allow(clippy::question_mark)]
fn decide_tool_calls(request: &ChatRequest) -> Vec<ProviderToolCall> {
    let Some(tools) = request.tools.as_ref() else {
        return Vec::new();
    };
    if tools.is_empty() {
        return Vec::new();
    }
    // "emptytest": a provider that returns nothing and never proposes tools, used
    // to exercise the empty-completion terminal.
    if request
        .messages
        .iter()
        .any(|m| m.content.to_lowercase().contains("emptytest"))
    {
        return Vec::new();
    }

    let Some(last) = request.messages.last() else {
        return Vec::new();
    };
    let last_user = request
        .messages
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User)
        .map(|m| m.content.to_lowercase());

    let task_stall = last_user
        .as_deref()
        .is_some_and(|text| text.contains("taskstalltest"));
    let creation_stall = last_user
        .as_deref()
        .is_some_and(|text| text.contains("taskcreatestalltest"));
    if last.role == ChatRole::Tool
        && ((task_stall && last.name.as_deref() == Some("begin_task_execution"))
            || (creation_stall && last.name.as_deref() == Some("create_task_plan")))
    {
        return Vec::new();
    }
    let last = if (task_stall || creation_stall)
        && last.role == ChatRole::System
        && (last
            .content
            .starts_with("Task execution is still incomplete.")
            || last
                .content
                .starts_with("Task execution decision required."))
    {
        request
            .messages
            .iter()
            .rev()
            .find(|message| message.role == ChatRole::Tool)
            .unwrap_or(last)
    } else {
        last
    };

    // Pathological-model test sentinel ("actloop"): keep requesting a NEW
    // capability group on every pass, never running a real tool. Exercises the
    // activation-budget hard-stop so the turn terminates instead of looping.
    // The requested group index derives from how many activation results already
    // exist, so each pass asks for a different group.
    if last_user
        .as_deref()
        .map(|s| s.contains("actloop"))
        .unwrap_or(false)
    {
        let seen = request
            .messages
            .iter()
            .filter(|m| {
                m.role == ChatRole::Tool
                    && m.name.as_deref() == Some(crate::capabilities::ACTIVATE_TOOL)
            })
            .count();
        let group = crate::capabilities::GROUP_TOOLS
            .get(seen)
            .map(|(g, _)| *g)
            .unwrap_or("research");
        return vec![ProviderToolCall {
            id: format!("call_actloop_{seen}"),
            name: crate::capabilities::ACTIVATE_TOOL.to_string(),
            arguments: serde_json::json!({ "groups": [group] }).to_string(),
        }];
    }

    // Post-activation pass: the last message is the `activate_capabilities`
    // tool-result, so propose the real tool the user's message now wants (the
    // group has been activated and its tools are offered).
    if last.role == ChatRole::Tool
        && last.name.as_deref().unwrap_or_default() == crate::capabilities::ACTIVATE_TOOL
    {
        let parallel = last_user
            .as_deref()
            .map(|text| text.contains("paralleltest"))
            .unwrap_or(false);
        if parallel && is_offered("delegate_to_agent", tools) {
            return vec![
                ProviderToolCall {
                    id: "call_mock_delegate_research".into(),
                    name: "delegate_to_agent".into(),
                    arguments: r#"{"role":"researcher","task":"Research the three most important facts about Paris."}"#.into(),
                },
                ProviderToolCall {
                    id: "call_mock_delegate_analyst".into(),
                    name: "delegate_to_agent".into(),
                    arguments: r#"{"role":"analyst","task":"Analyze the practical implications of those Paris facts."}"#.into(),
                },
            ];
        }
        let real = last_user.as_deref().and_then(wanted_tool);
        return real
            .filter(|t| is_offered(&t.name, tools))
            .into_iter()
            .collect();
    }

    // Deterministic task-plan execution sequence. It proves dependency promotion
    // and requires real task states/evidence rather than merely creating a plan.
    //
    // The decision is driven by the ACTUAL task statuses in the tool result, not by
    // substring presence: a plan JSON always contains BOTH task ids, so matching on
    // "contains task-design" jumped straight to completing design and skipped the
    // research step entirely.
    if last.role == ChatRole::Tool {
        let tool_name = last.name.as_deref().unwrap_or_default();
        if last_user
            .as_deref()
            .map(|t| t.contains("trailtask") || t.contains("plantest"))
            .unwrap_or(false)
        {
            let status_of = |task_id: &str| -> Option<String> {
                let parsed: serde_json::Value = serde_json::from_str(&last.content).ok()?;
                parsed
                    .pointer("/plan/tasks")
                    .and_then(|t| t.as_array())
                    .and_then(|tasks| {
                        tasks
                            .iter()
                            .find(|t| t.get("id").and_then(|v| v.as_str()) == Some(task_id))
                    })
                    .and_then(|t| t.get("status"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
            };
            let research = status_of("task-research");
            let design = status_of("task-design");
            // Only drive the benchmark's dependency-ordered plan. A different plan
            // (e.g. a test fixture with its own task ids) must not be forced through
            // this sequence.
            let is_benchmark_plan = research.is_some() && design.is_some();

            if tool_name == "create_task_plan" && is_benchmark_plan {
                return vec![ProviderToolCall {
                    id: "call_mock_begin_plan".into(),
                    name: "begin_task_execution".into(),
                    arguments:
                        r#"{"plan_id":"benchmark-plan","task_ids":["task-research","task-design"]}"#
                            .into(),
                }];
            }
            if tool_name == "begin_task_execution" {
                // Only this branch proposes begin_task_execution (for the benchmark
                // plan), and its result carries no plan.tasks â€” so continue the
                // sequence unconditionally here.
                return vec![ProviderToolCall {
                    id: "call_mock_research_in_progress".into(),
                    name: "update_task".into(),
                    arguments: r#"{"plan_id":"benchmark-plan","task_id":"task-research","to":"in_progress","result":"Starting research"}"#.into(),
                }];
            }
            // Research is in progress â†’ complete it (evidence required).
            if tool_name == "update_task" && research.as_deref() == Some("in_progress") {
                return vec![ProviderToolCall {
                    id: "call_mock_research_complete".into(),
                    name: "complete_task".into(),
                    arguments: r#"{"plan_id":"benchmark-plan","task_id":"task-research","summary":"Research evidence gathered and reviewed"}"#.into(),
                }];
            }
            // Research completed and design is now ready â†’ start design.
            if tool_name == "complete_task"
                && research.as_deref() == Some("completed")
                && design.as_deref() == Some("ready")
            {
                return vec![ProviderToolCall {
                    id: "call_mock_design_in_progress".into(),
                    name: "update_task".into(),
                    arguments: r#"{"plan_id":"benchmark-plan","task_id":"task-design","to":"in_progress","result":"Dependency met; starting design"}"#.into(),
                }];
            }
            // Design is in progress â†’ complete it.
            if tool_name == "update_task" && design.as_deref() == Some("in_progress") {
                return vec![ProviderToolCall {
                    id: "call_mock_design_complete".into(),
                    name: "complete_task".into(),
                    arguments: r#"{"plan_id":"benchmark-plan","task_id":"task-design","summary":"Design completed after research dependency passed"}"#.into(),
                }];
            }
        }
    }

    // Only the initial bare-user pass proposes a tool; once any tool-result
    // exists the mock answers from the results instead (multi-pass termination).
    if last.role != ChatRole::User {
        // The nudge-first sentinels (nudgetest / nudgecontinuetest / stalktest)
        // must NOT end_turn right after their tool result: they write an
        // unfinished intro / plan so the completion nudge fires, and only the
        // NUDGED pass (delivered_final) ends the turn. Every other tool-result
        // pass is a well-behaved finished model: declare done via end_turn.
        let nudge_first = request.messages.iter().any(|m| {
            let t = m.content.to_lowercase();
            t.contains("nudgetest") || t.contains("nudgecontinuetest") || t.contains("stalktest")
        });
        if !nudge_first && is_offered(crate::tools::definitions::end_turn::END_TURN_TOOL, tools) {
            return vec![ProviderToolCall {
                id: "call_mock_end_turn_after_tool".into(),
                name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                arguments: "{}".to_string(),
            }];
        }
        return Vec::new();
    }

    let wanted = last.content.to_lowercase();
    // 'endturntest': a tool-capable model that runs a real tool, then on the next
    // pass (tool result in hand) calls the exclusive end_turn to declare itself
    // finished. Exercises the model-declared-finality loop: the turn ends only
    // when the model says so via end_turn.
    if wanted.contains("endturntest") {
        // After real tool work (a calculator call), the next pass ends the turn
        // explicitly via end_turn â€” the well-behaved model contract.
        let has_tool_result = request
            .messages
            .iter()
            .any(|m| m.role == ChatRole::Tool);
        if has_tool_result {
            if is_offered(crate::tools::definitions::end_turn::END_TURN_TOOL, tools) {
                return vec![ProviderToolCall {
                    id: "call_mock_end_turn".into(),
                    name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                    arguments: "{}".to_string(),
                }];
            }
        } else {
            // First user pass: run the calculator (real work).
            if is_offered("calculator", tools) {
                return vec![ProviderToolCall {
                    id: "call_mock_endturn_calc".into(),
                    name: "calculator".into(),
                    arguments: r#"{"expression": "2 + 2"}"#.into(),
                }];
            }
        }
    }

    if wanted.contains("paralleltest") {
        if is_offered("delegate_to_agent", tools) {
            return vec![
                ProviderToolCall {
                    id: "call_mock_delegate_research".into(),
                    name: "delegate_to_agent".into(),
                    arguments: r#"{"role":"researcher","task":"Research the three most important facts about Paris."}"#.into(),
                },
                ProviderToolCall {
                    id: "call_mock_delegate_analyst".into(),
                    name: "delegate_to_agent".into(),
                    arguments: r#"{"role":"analyst","task":"Analyze the practical implications of those Paris facts."}"#.into(),
                },
            ];
        }
        return vec![ProviderToolCall {
            id: "call_mock_act_subagents".into(),
            name: crate::capabilities::ACTIVATE_TOOL.to_string(),
            arguments: r#"{"groups":["subagents"]}"#.into(),
        }];
    }
    // "stalktest": propose the real tool exactly ONCE (via the media activation),
    // then STOP proposing tools so the reply path (long unfinished plan â†’ on the
    // completion nudge â†’ real answer) runs. Without this guard the mock would keep
    // re-proposing generate_image on every pass and never reach the answer reply.
    if request
        .messages
        .iter()
        .any(|m| m.content.to_lowercase().contains("stalktest"))
        && request
            .messages
            .iter()
            .any(|m| m.role == ChatRole::Tool && m.name.as_deref() == Some("generate_image"))
    {
        return Vec::new();
    }

    let Some(call) = wanted_tool(&wanted) else {
        // thinkrecover: the FIRST pass reasons without answering (a thinking-only
        // stall) so the backend nudges; the NUDGED pass then writes the recovery
        // answer and delivered_final ends the turn with end_turn. Returning
        // end_turn here would skip the nudge and drop the recovery text.
        let think_recover_first = request.messages.iter().any(|m| {
            m.role == ChatRole::User
                && m.content.to_lowercase().contains("thinkrecover")
        }) && !request.messages.iter().any(|m| {
            m.role == ChatRole::System
                && (m.content.contains("may still be incomplete")
                    || m.content.contains("COMPLETE final answer")
                    || m.content.contains("You have not called end_turn yet")
                    || m.content.contains("finished reasoning without calling a tool"))
        });
        if think_recover_first {
            return Vec::new();
        }
        // A well-behaved model answers and then declares itself done via the
        // exclusive `end_turn` tool. This is the ONLY way a tool-capable turn
        // ends on its own (model-declared finality). Offer end_turn when the
        // model supports tools; a tool-less path has no loop at all.
        if is_offered(crate::tools::definitions::end_turn::END_TURN_TOOL, tools) {
            return vec![ProviderToolCall {
                id: "call_mock_end_turn_plain".into(),
                name: crate::tools::definitions::end_turn::END_TURN_TOOL.to_string(),
                arguments: "{}".to_string(),
            }];
        }
        return Vec::new();
    };
    if is_offered(&call.name, tools) {
        return vec![call];
    }
    // Not offered yet â†’ activate the owning capability group first.
    let Some(group) = group_for_tool(&call.name) else {
        return Vec::new();
    };
    vec![ProviderToolCall {
        id: format!("call_mock_act_{group}"),
        name: crate::capabilities::ACTIVATE_TOOL.to_string(),
        arguments: serde_json::json!({ "groups": [group] }).to_string(),
    }]
}

/// A simulated reasoning passage streamed before the answer, so the thinking UI
/// is visible and testable without a live provider. Gets longer when asked to
/// "think more".
fn build_thinking(request: &ChatRequest, think_more: bool) -> String {
    let last_user = request
        .messages
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User)
        .map(|m| m.content.clone())
        .unwrap_or_default();
    let base = format!(
        "Let me think about your request.\n\n\
Iâ€™ll address â€œ{last_user}â€ step by step, keep the reply concise, and present it cleanly.\n\n\
(Iâ€™m the Sing AI mock assistant streaming my reasoning before the answer.)"
    );
    if think_more {
        format!(
            "{base}\n\n\
Since you asked me to think harder, let me reconsider a few angles, double-check the \
steps, and make sure nothing is missed before answering. The extra reasoning shows up \
here so you can watch the chain of thought stream in as it happens."
        )
    } else {
        base
    }
}

fn build_reply(request: &ChatRequest) -> String {
    // "stalktest": reproduce a model that runs a real tool then writes ONLY a long
    // UNFINISHED plan (no terminal punctuation). On the completion nudge it finally
    // delivers the actual answer. This lets the announce-without-action regression
    // prove the nudge fires (the bare plan alone is never a final answer).
    if request
        .messages
        .iter()
        .any(|m| m.content.to_lowercase().contains("stalktest"))
    {
        let nudged = request.messages.iter().any(|m| {
            m.role == ChatRole::System
                && (m.content.contains("may still be incomplete")
                    || m.content.contains("finish the task")
                    || m.content.contains("COMPLETE final answer")
                    || m.content.contains("Activation without use")
                    || m.content.contains("not actually run it"))
        });
        if nudged {
            return "Here is the finished single-file website for Miriams Bees: a polished, \
                    animated landing page with the custom hero imagery, a section for each \
                    product, and a contact block. I've delivered the file."
                .to_string();
        }
        // The long, unfinished plan â€” exactly the reported stall.
        return "I'll build a stunning single-page website for Miriams Bees. Here's my plan: \
                Generate custom hero/branding imagery, Build a polished animated single-file \
                website, Deliver the final file. Let me activate the tools I need:Step 1: \
                Generate custom imagery"
            .to_string();
    }
    // If the last message is a tool result, the mock summarizes it (mirroring a
    // real model using the tool output to answer).
    if let Some(last) = request.messages.last() {
        if last.role == ChatRole::Tool {
            let summary: String = last.content.chars().take(220).collect();
            if last.name.as_deref() == Some("personal_memory")
                && (last.content.contains("blue") || last.content.contains("favorite color"))
            {
                return "Research outcome: the retrieved result states that the favorite color is blue. The result was used as evidence for this answer.".to_string();
            }
            if last.name.as_deref() == Some("complete_task") {
                if request
                    .messages
                    .iter()
                    .rev()
                    .find(|m| m.role == ChatRole::User)
                    .map(|m| m.content.to_lowercase().contains("plantest"))
                    .unwrap_or(false)
                {
                    return "PLAN_EXECUTED: task-research completed with evidence; task-design completed after the dependency became ready. Both tasks are completed.".to_string();
                }
                if last.content.contains("task-research") || last.content.contains("task-design") {
                    return "PLAN_EXECUTED: task-research completed with evidence; task-design completed after the dependency became ready. Both tasks are completed.".to_string();
                }
            }
            return format!(
                "The calculation result is **{summary}**.\n\n\
(This answer was produced **after** the mock model ran the calculator tool and received the result back â€” \
the full multi-step tool loop is working end to end.)"
            );
        }
    }

    // Pull the last user message to anchor the reply.
    let last_user = request
        .messages
        .iter()
        .rev()
        .find(|m| m.role == ChatRole::User)
        .map(|m| m.content.clone())
        .unwrap_or_default();

    let echo: &str = if last_user.is_empty() {
        "I'm the Sing AI mock assistant."
    } else {
        last_user.trim()
    };
    if echo.to_lowercase().contains("length-test") || echo.to_lowercase().contains("longbenchmark")
    {
        let part = "STREAM-INTEGRITY-CHECK: this deterministic benchmark paragraph remains intact across chunks.\n";
        return part.repeat(180);
    }
    if echo.to_lowercase().contains("continuetest") {
        let part = "CONTINUATION-CHECK: this second streamed segment is preserved after the truncated segment.\n";
        return part.repeat(100);
    }

    format!(
        "You said: {echo}\n\n\
This is a **simulated streaming response** from the Sing AI mock provider, running in development mode.\n\n\
- Configured model: `{model}`\n- The streaming pipeline, markdown rendering, code highlighting, stop/cancel, and copy actions all work against data like this.\n\n\
```rust\nfn hello(name: &str) -> String {{\n    format!(\"Hello, {{name}}!\")\n}}\n```\n\n\
When a real provider is authorized and configured, the same UI will stream live completions through this exact code path.",
        model = request.model
    )
}

/// The deterministic answer used by the `ultratest` sentinel. It is long enough
/// to be a realistic final answer and is emitted verbatim by every ULTRA stage,
/// so a regression that appends stage output instead of replacing it shows up as
/// repeated copies of this exact text.
fn ultra_answer() -> String {
    "ULTRA answer: the verified result is 42.\n\n\
     - Step 1: the inputs were checked against the source data.\n\
     - Step 2: the computation was re-run and matched.\n\
     - Step 3: the wording was tightened so the conclusion is unambiguous.\n\n\
     This is the single final answer for the turn."
        .to_string()
}

fn estimate_tokens(request: &ChatRequest) -> u64 {
    // Rough heuristic; only used by the mock for display.
    request
        .messages
        .iter()
        .map(|m| m.content.len() / 4)
        .sum::<usize>() as u64
}

/// Produce an SSE-style stream that either proposes a tool call or emits the
/// reply in small chunks.
fn stream_reply(
    content: String,
    thinking: String,
    input_tokens: u64,
    tool_calls: Vec<ProviderToolCall>,
    trail_text: bool,
    cancellation: tokio::sync::watch::Receiver<bool>,
    finish_reason: crate::providers::traits::FinishReason,
) -> impl Stream<Item = anyhow::Result<StreamEvent>> + Send {
    let thinking_chunks: Vec<String> = split_into_chunks(&thinking, 40);
    let chunks: Vec<String> = split_into_chunks(&content, 40);

    async_stream::stream! {
        // Small initial delay makes streaming feel realistic.
        tokio::time::sleep(Duration::from_millis(80)).await;

        // Stream the thinking passage first.
        for t in thinking_chunks {
            if *cancellation.borrow() {
                yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(0), reasoning_tokens: None, cached_input_tokens: None, finish_reason: crate::providers::traits::FinishReason::Stop });
                return;
            }
            yield Ok(StreamEvent::Thinking(t));
            tokio::time::sleep(Duration::from_millis(35)).await;
        }

        // "trailtask": emit the full answer text first, THEN the tool call â€”
        // mirroring a real model that already wrote its final answer but still
        // proposes a local task tool in the same pass.
        if trail_text {
            if let Some(call) = tool_calls.first() {
                let chunks = chunks.clone();
                for chunk in &chunks {
                    if *cancellation.borrow() {
                        yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(0), reasoning_tokens: None, cached_input_tokens: None, finish_reason: crate::providers::traits::FinishReason::Stop });
                        return;
                    }
                    yield Ok(StreamEvent::Delta(chunk.clone()));
                    tokio::time::sleep(Duration::from_millis(45)).await;
                }
                let ot = estimate_tokens_only(&call.arguments);
                yield Ok(StreamEvent::ToolCall(call.clone()));
                yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(ot), reasoning_tokens: None, cached_input_tokens: None, finish_reason: crate::providers::traits::FinishReason::Stop });
                return;
            }
        }

        // When the mock decides a tool call, emit it and stop (the caller runs it
        // and then asks the mock again with the result).
        if !tool_calls.is_empty() {
            let output_tokens = tool_calls.iter()
                .map(|call| estimate_tokens_only(&call.arguments))
                .sum::<u64>();
            for call in tool_calls {
                yield Ok(StreamEvent::ToolCall(call));
            }
            yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(output_tokens), reasoning_tokens: None, cached_input_tokens: None, finish_reason: crate::providers::traits::FinishReason::Stop });
            return;
        }

        for (idx, chunk) in chunks.iter().enumerate() {
            if *cancellation.borrow() {
                yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(0), reasoning_tokens: None, cached_input_tokens: None, finish_reason: crate::providers::traits::FinishReason::Stop });
                return;
            }
            yield Ok(StreamEvent::Delta(chunk.clone()));
            tokio::time::sleep(Duration::from_millis(45)).await;
            if idx + 1 == chunks.len() {
                break;
            }
        }
        let output_tokens = estimate_tokens_only(&content);
        yield Ok(StreamEvent::Done { input_tokens: Some(input_tokens), output_tokens: Some(output_tokens), reasoning_tokens: None, cached_input_tokens: None, finish_reason });
    }
}

fn split_into_chunks(s: &str, size: usize) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let end = (i + size).min(chars.len());
        out.push(chars[i..end].iter().collect());
        i = end;
    }
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

fn estimate_tokens_only(s: &str) -> u64 {
    (s.len() / 4) as u64
}

// Re-export for the registry.
pub type MockProviderShared = Arc<MockProvider>;

#[cfg(test)]
mod tool_sentinel_tests {
    use super::*;

    fn req(content: &str) -> ChatRequest {
        ChatRequest {
            model: "mock/auto".into(),
            messages: vec![ChatMessage::new(ChatRole::User, content)],
            max_output_tokens: None,
            think_more: false,
            reasoning_effort: None,
            tools: Some(vec![ToolSpec {
                name: "delegate_to_agent".into(),
                description: "x".into(),
                parameters: serde_json::json!({}),
            }]),
        }
    }

    #[test]
    fn delegate_sentinel_proposes_tool() {
        let calls = decide_tool_calls(&req("delegatetest please handle this"));
        assert!(
            !calls.is_empty(),
            "delegatetest must propose a delegate_to_agent call"
        );
        assert_eq!(calls[0].name, "delegate_to_agent");
    }

    #[test]
    fn empty_tools_means_no_call() {
        let mut r = req("delegatetest x");
        r.tools = None;
        assert!(decide_tool_calls(&r).is_empty());
    }
}
