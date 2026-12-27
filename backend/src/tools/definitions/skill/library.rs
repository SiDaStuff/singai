//! Read-only documents available exclusively through the skill tool.
#[derive(Debug)]
pub struct Skill {
    pub name: &'static str,
    pub title: &'static str,
    pub guide: &'static str,
}

macro_rules! guide {
    ($name:literal, $title:literal) => {
        Skill {
            name: $name,
            title: $title,
            guide: include_str!(concat!($name, ".md")),
        }
    };
}

pub static SKILLS: &[Skill] = &[
    guide!("design", "Interface design"),
    guide!("accessibility", "Accessibility"),
    guide!("coding", "Software implementation"),
    guide!("debugging", "Debugging"),
    guide!("testing", "Software testing"),
    guide!("architecture", "System architecture"),
    guide!("databases", "Databases and SQL"),
    guide!("operations", "Deployment and reliability"),
    guide!("research", "Research and fact checking"),
    guide!("analysis", "Data analysis"),
    guide!("visualization", "Data visualization"),
    guide!("spreadsheets", "Spreadsheets"),
    guide!("math", "Math and proofs"),
    guide!("teaching", "Teaching and practice"),
    guide!("writing", "Writing"),
    guide!("editing", "Editing and revision"),
    guide!("translation", "Translation"),
    guide!("summarization", "Summaries"),
    guide!("documents", "Professional documents"),
    guide!("presentations", "Presentation design"),
    guide!("email", "Email and correspondence"),
    guide!("career", "Career and interviews"),
    guide!("planning", "Project planning"),
    guide!("product", "Product strategy"),
    guide!("marketing", "Marketing"),
    guide!("creative_writing", "Creative writing"),
    guide!("images", "Image direction and editing"),
    guide!("video", "Video and motion"),
    guide!("audio", "Audio and spoken media"),
    guide!("travel", "Travel planning"),
    guide!("cooking", "Cooking and meal planning"),
    guide!("budgeting", "Everyday budgets"),
    guide!("health", "Health information"),
    guide!("legal", "Legal documents and policy"),
    guide!("finance", "Financial comparisons"),
    guide!("science", "Scientific evidence"),
    guide!("shopping", "Shopping and product comparisons"),
    guide!("support", "Customer support"),
    guide!("fitness", "Fitness planning"),
    guide!("games", "Game design and playtesting"),
];

pub fn lookup(name: &str) -> Option<&'static Skill> {
    SKILLS.iter().find(|skill| skill.name == name)
}

// Bound work even when a turn contains a pasted document. Quoted material,
// Markdown code and links are ignored when checking for an opt-out.
fn request_text(prompt: &str) -> String {
    let mut visible = String::new();
    let mut closing = None;
    let mut previous = ' ';
    for ch in prompt.chars().take(4096) {
        if let Some(end) = closing {
            if end == ch {
                closing = None;
            }
        } else {
            closing = match ch {
                '"' | '`' | '~' => Some(ch),
                '\'' if !previous.is_alphanumeric() => Some(ch),
                '“' => Some('”'),
                '‘' => Some('’'),
                '«' => Some('»'),
                '>' if visible.rsplit('\n').next().unwrap_or("").trim().is_empty() => Some('\n'),
                _ => None,
            };
            if closing.is_some() {
                visible.push(' ');
            } else if ch.is_alphanumeric() {
                visible.extend(ch.to_lowercase());
            } else if matches!(ch, '.' | '?' | '!' | ';' | '\n' | ':') {
                visible.push('\n');
            } else {
                visible.push(' ');
            }
        }
        previous = ch;
    }
    visible
}

fn position(text: &str, phrase: &str) -> Option<usize> {
    text.match_indices(phrase).find_map(|(index, _)| {
        let before = &text[..index];
        let after = &text[index + phrase.len()..];
        ((before.is_empty() || before.ends_with(' '))
            && (after.is_empty() || after.starts_with(' ')))
        .then_some(index)
    })
}

fn first_of(text: &str, choices: &str) -> Option<usize> {
    choices.split('|').filter_map(|s| position(text, s)).min()
}

/// Honor explicit turn-level opt-outs without inferring any subject or skill.
pub fn opted_out(prompt: &str) -> bool {
    let visible = request_text(prompt);
    let words = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    first_of(&words, concat!(
        "no skills|no tools|without skills|without tools|disable skills|skip skills|",
        "do not use skills|don t use skills|dont use skills|do not use any skills|don t use any skills|",
        "do not use tools|don t use tools|do not use any tools|don t use any tools|never use skills|never use tools"
    )).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_direct_opt_outs_disable_skills() {
        assert!(opted_out("Build a site. No skills please."));
        assert!(opted_out("Please don't use any tools. Write a story."));
        assert!(!opted_out("Quote `no skills` and build a page"));
        assert!(!opted_out(r#"Translate "without tools" into French"#));
        assert!(!opted_out("Build a landing page"));
    }
}
