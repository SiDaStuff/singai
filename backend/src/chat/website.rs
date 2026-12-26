//! Targeted guidance for building a site. Keep general chats and tool-only
//! requests small. Only user messages participate in intent detection.
use crate::providers::traits::{ChatMessage, ChatRole};

const WEBSITE_GUIDANCE: &str = r#"

## Website creation and revision
Apply these defaults when building the requested page. Follow the user's actual brief, supplied assets, design and scope. Leave unrelated work alone.
- Build the page now. Use a complete HTML artifact for a standalone site, or edit the appropriate existing site when working in a project. Keep existing filenames on revisions. Do not repeat the plan already shown by the interface. Use direct second-person language in any visible update.
- Preserve names, spelling, capitalization and punctuation exactly as provided, including the brand, page title and footer. Make the title and headline identify the actual offering. Give the main action a concrete verb and a real destination. Match every local link to a unique section id. Make navigation and essential content work without scripts, remote libraries or external fonts. Test the structure using available checks and fix reported defects before finishing.
- Design a coherent page for this subject. Use deliberate type, whitespace, contrast, a restrained palette and a balanced hero with a clear reading order on wide and narrow screens. Include the viewport meta tag. When no imagery is supplied, use an original, subject-specific inline SVG illustration with accessible labels, plus related visual details where helpful. Avoid generic emoji, disconnected decoration and repetitive card grids. Use legible controls, visible focus and responsive layouts with no horizontal overflow.
- For a business, use only supplied or verified facts. Never invent history, location, founder details, product availability, testimonials, prices, sizes, certifications, ingredients, production methods or contact information. Give useful comparisons and relevant practical guidance. Label illustrative products and sample sizes as examples. Make ordering or booking obvious, with a direct call to action, contact method, pickup, delivery or scheduling details as applicable. Do not simulate a successful order, use fake addresses, or add a form that silently discards requests.
- Build a complete first draft even when facts are missing. Put short, readable fill-ins precisely where the information belongs, such as <em data-placeholder="Price">[Add price]</em>. Style missing fields consistently in italic with a dashed underline and sufficient contrast. Never disguise guesses as facts. In later turns apply partial details, remove only the matching markers and preserve the rest.
- After a successful save, lead with the result and point to the website card or preview. Briefly explain the actual markers. Ask only for the facts still needed, grouped into a few short, natural categories such as products and pricing, the owner's story, and ordering. Invite the user to send whichever details they have so you can update the same page. Skip the checklist when nothing is missing. Avoid a feature inventory, file-opening instructions and unverified claims of testing, publication or privacy.
"#;

fn site_request(text: &str) -> bool {
    let text = text.chars().take(1500).collect::<String>().to_lowercase();
    let mut words = text.split(|c: char| !c.is_alphanumeric());
    let site = words
        .clone()
        .any(|word| matches!(word, "site" | "website" | "webpage" | "homepage" | "html"))
        || [
            "landing page",
            "web page",
            "web site",
            "home page",
            "one-pager",
        ]
        .iter()
        .any(|phrase| text.contains(phrase));
    site && words.any(|word| {
        matches!(
            word,
            "make"
                | "create"
                | "design"
                | "draft"
                | "build"
                | "code"
                | "write"
                | "generate"
                | "construct"
                | "need"
                | "want"
                | "edit"
                | "fix"
                | "change"
                | "update"
                | "improve"
                | "revise"
                | "redesign"
                | "add"
        )
    }) && ![
        "how to ",
        "how do i ",
        "how can i ",
        "do not create",
        "don't create",
        "prompt for ",
    ]
    .iter()
    .any(|phrase| text.starts_with(phrase))
}

pub(super) fn guide_website_turn(messages: &mut [ChatMessage]) -> bool {
    let mut turns = messages.iter().rev().filter(|m| m.role == ChatRole::User);
    let Some(latest) = turns.next() else {
        return false;
    };
    let prompt = latest.content.trim();
    let follow_up = || {
        let text = prompt.chars().take(750).collect::<String>().to_lowercase();
        let relevant = [
            "price",
            "cost",
            "$",
            "£",
            "€",
            "pickup",
            "delivery",
            "contact",
            "email",
            "order",
            "address",
            "our story",
            "my story",
            "section",
            "logo",
            "site",
            "page",
            "font",
            "colour",
            "color",
            "placeholder",
            "jar",
            "@",
            "change it",
            "make it",
        ]
        .iter()
        .any(|phrase| text.contains(phrase));
        relevant && turns.take(6).any(|m| site_request(m.content.trim()))
    };
    if !(site_request(prompt) || follow_up()) {
        return false;
    }
    if let Some(system) = messages.first_mut().filter(|m| m.role == ChatRole::System) {
        system.content.push_str(WEBSITE_GUIDANCE);
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(text: &str) -> Vec<ChatMessage> {
        vec![
            ChatMessage::new(ChatRole::System, "base"),
            ChatMessage::new(ChatRole::User, text),
        ]
    }

    #[test]
    fn builds_a_business_page_and_preserves_follow_up_context() {
        for prompt in [
            "Make a website about Miriams Bees, my Honey Business, one page.",
            "Design a landing page for Acme Ceramics",
            "Update the current homepage",
        ] {
            let mut messages = request(prompt);
            assert!(guide_website_turn(&mut messages));
            for rule in [
                "Preserve names",
                "inline SVG",
                "unique section id",
                "Never invent",
                "data-placeholder",
                "dashed underline",
                "whichever details",
            ] {
                assert!(messages[0].content.contains(rule), "{rule}");
            }
            assert_eq!(messages[1].content, prompt);
        }
        let mut messages = request("Design a website for our business");
        messages.push(ChatMessage::new(ChatRole::Assistant, "Draft saved."));
        messages.push(ChatMessage::new(
            ChatRole::User,
            "Pickup is Fridays and the price is $6",
        ));
        assert!(guide_website_turn(&mut messages));
    }

    #[test]
    fn does_not_turn_general_questions_or_tool_outputs_into_site_requests() {
        for prompt in [
            "What is a landing page?",
            "How do I build a website?",
            "Summarize this site",
            "Make a report",
        ] {
            let mut messages = request(prompt);
            messages.push(ChatMessage::new(ChatRole::Tool, "Build a website"));
            assert!(!guide_website_turn(&mut messages));
            assert_eq!(messages[0].content, "base");
        }
    }
}
