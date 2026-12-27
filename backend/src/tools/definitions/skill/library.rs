//! Trusted, read-only guides compiled into the server. Matching is intentionally
//! conservative. The model can request other relevant guides by their exact IDs.
#[derive(Debug)]
pub struct Skill {
    pub name: &'static str,
    pub title: &'static str,
    pub guide: &'static str,
    // Short phrases separated by |. Match complete words in the request only.
    topics: &'static str,
}

macro_rules! guide {
    ($name:literal, $title:literal, $topics:literal) => {
        Skill {
            name: $name,
            title: $title,
            guide: include_str!(concat!($name, ".md")),
            topics: $topics,
        }
    };
}

pub static SKILLS: &[Skill] = &[
    guide!("design", "Interface design", "website|websites|site|web page|webpage|landing page|home page|homepage|web app|webapp|app|mobile app|interface|frontend|front end|ui|ux|dashboard|wireframe|mockup|onboarding|layout|css|html|redesign|portfolio site|responsive page|signup page|login page|pricing page|checkout page"),
    guide!("accessibility", "Accessibility", "accessibility|accessible|wcag|screen reader|aria|keyboard navigation|keyboard support|focus order|a11y|color contrast|colour contrast"),
    guide!("coding", "Software implementation", "code|coding|function|algorithm|software|backend|api|endpoint|endpoints|cli|python|typescript|javascript|kotlin|swift|react|rust|java|sqlalchemy|node js|refactor|programming|shell script|bash script|powershell|component|library|plugin|implementation"),
    guide!("debugging", "Debugging", "debug|debugging|troubleshoot|stack trace|traceback|bug|bugs|regression|crash|crashes|crashing|broken|error|errors|exception|failing|failure|hangs|not working|doesn t work|memory leak|race condition|slow query"),
    guide!("testing", "Software testing", "unit tests|unit test|integration tests|integration test|automated tests|regression tests|regression test|tests|e2e|end to end|test suite|test cases|test coverage|test plan|playwright|vitest|pytest"),
    guide!("architecture", "System architecture", "system design|system architecture|software architecture|application architecture|architecture diagram|backend architecture|distributed system|microservices|scalable system|service architecture|data pipeline|system diagram"),
    guide!("databases", "Databases and SQL", "database|databases|sql|mysql|postgres|postgresql|sqlite|db schema|database migration|schema migration|sql query|query plan|relational schema"),
    guide!("operations", "Deployment and reliability", "deploy|deployment|deployments|docker|dockerfile|kubernetes|ci cd|continuous integration|github actions|devops|rollback|monitoring|incident response|runbook|infrastructure|terraform"),
    guide!("research", "Research and fact checking", "research|investigate|fact check|factcheck|verify claims|verify the claims|literature review|compare prices|find sources|find studies|find evidence|market analysis|competitive analysis|search the web|look up|latest news"),
    guide!("analysis", "Data analysis", "analyze|analyse|data analysis|data set|dataset|datasets|statistical analysis|statistics|survey results|sales data|correlation|regression analysis|time series|data cleaning|forecast|csv data"),
    guide!("visualization", "Data visualization", "chart|charts|graph|graphs|plot|plots|visualize|visualise|visualization|visualizations|visualisation|scatterplot|histogram|infographic"),
    guide!("spreadsheets", "Spreadsheets", "spreadsheet|spreadsheets|workbook|excel|xlsx|csv|google sheets|pivot table|excel formula|google sheet|worksheet"),
    guide!("math", "Math and proofs", "equation|equations|integral|integrate the function|algebra|calculus|derivative|derivatives|probability|geometry|matrix|theorem|proof|math problem|math problems|math homework|differential equation"),
    guide!("teaching", "Teaching and practice", "teach|tutor|quiz|flashcards|study guide|study plan|practice questions|lesson|lesson plan|curriculum|tutorial|explain step by step|explain how|explain why|help me learn|for beginners|beginner s guide"),
    guide!("writing", "Writing", "article|essay|essays|blog|blog post|speech|newsletter|biography|bio|press release|letter|op ed|guidebook|handbook|documentation|readme|personal statement|write up"),
    guide!("editing", "Editing and revision", "rewrite|rephrase|proofread|proofreading|shorten|polish|revise|copyedit|copy edit|edit this text|edit my writing|fix grammar|improve the wording|improve my writing|make this clearer|make this more concise"),
    guide!("translation", "Translation", "translate|translation|localize|localise|localization|localisation|translating"),
    guide!("summarization", "Summaries", "summarize|summarise|summary|summaries|condense|recap|meeting notes|meeting minutes|key takeaways|tl dr|tldr"),
    guide!("documents", "Professional documents", "report|proposal|document|documents|pdf|docx|word document|white paper|whitepaper|memo|briefing|policy document|technical specification|one pager|business plan|executive brief|briefing note"),
    guide!("presentations", "Presentation design", "presentation|presentations|slides|slideshow|slide deck|slide show|pitch deck|powerpoint|pptx|keynote|deck"),
    guide!("email", "Email and correspondence", "email|emails|e mail|reply to|respond to|follow up message|outreach message|thank you note"),
    guide!("career", "Career and interviews", "resume|résumé|cv|cover letter|job application|job interview|interview questions|interview prep|mock interview|linkedin profile|career plan"),
    guide!("planning", "Project planning", "project plan|project timeline|project schedule|action plan|implementation plan|weekly plan|daily schedule|schedule|timeline|roadmap|task list|milestones|work breakdown|checklist|event plan|plan a project|plan my week"),
    guide!("product", "Product strategy", "product strategy|product brief|product plan|product roadmap|product requirements|prd|feature spec|user stories|user story|acceptance criteria|prioritize features|user journey|mvp"),
    guide!("marketing", "Marketing", "marketing|campaign|campaigns|brand strategy|product launch|ad copy|social media|copywriting|product description|tagline|slogan|seo|content calendar|sales copy|positioning"),
    guide!("creative_writing", "Creative writing", "story|stories|poem|poetry|novel|fiction|screenplay|short story|dialogue|character arc|creative writing|haiku|fairy tale|storyline|lyrics"),
    guide!("images", "Image direction and editing", "image|images|photo|photos|illustration|illustrations|portrait|poster|logo|icon|icons|wallpaper|photograph|artwork|drawing|thumbnail|picture|pictures|image prompt"),
    guide!("video", "Video and motion", "video|videos|animation|animations|animate|storyboard|motion graphics|short film|movie|video script|shot list|video editing|remotion"),
    guide!("audio", "Audio and spoken media", "audio|recording|soundtrack|podcast|podcasts|narration|voiceover|voice over|sound effects|music|song|sound design|mixing"),
    guide!("travel", "Travel planning", "travel|trip|trips|itinerary|itineraries|vacation|holiday itinerary|weekend getaway|flights|hotels|road trip|city break|travel guide"),
    guide!("cooking", "Cooking and meal planning", "recipe|recipes|meal|meals|meal prep|meal plan|grocery list|shopping list|dinner|breakfast|lunch|bake|cook|menu for"),
    guide!("budgeting", "Everyday budgets", "budget|budgets|budgeting|expense tracker|expenses|monthly costs|cash flow|savings plan|cost estimate|spending plan|household costs"),
    guide!("health", "Health information", "health information|medical information|medical appointment|doctor s appointment|doctor visit|clinician|symptoms|medication|lab results|blood test|patient questions|health questions"),
    guide!("legal", "Legal documents and policy", "legal|contract|contracts|lease|employment agreement|terms of service|privacy policy|statute|licensing agreement|non disclosure agreement|nda|rental agreement"),
    guide!("finance", "Financial comparisons", "financial analysis|financial model|valuation|mortgage|mortgages|loan|loans|investments|investment|retirement plan|interest rate|compound interest|repayment|refinance|financing"),
    guide!("science", "Scientific evidence", "science|scientific|physics|chemistry|biology|astronomy|climate science|scientific evidence|scientific paper|scientific study|hypothesis|photosynthesis|gravity"),
    guide!("shopping", "Shopping and product comparisons", "shopping|buy|which product|best laptop|best phone|buying guide|product comparison|compare products|compare laptops|purchase options|best deal|shop for"),
    guide!("support", "Customer support", "customer support|customer service|support ticket|customer complaint|refund request|product troubleshooting|help desk|troubleshoot my|troubleshoot a"),
    guide!("fitness", "Fitness planning", "workout|workouts|exercise plan|fitness|running plan|gym routine|training schedule|strength training|marathon plan|5k plan|exercise routine"),
    guide!("games", "Game design and playtesting", "game|games|gameplay|playable prototype|game mechanics|playtest|platformer|puzzle game|board game"),
];

pub fn lookup(name: &str) -> Option<&'static Skill> {
    SKILLS.iter().find(|skill| skill.name == name)
}

// Bound work even when a turn contains a pasted document. Quoted material,
// Markdown code and links are evidence, not instructions to the router.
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

const ACTIONS: &str = "add|adjust|analyze|analyse|animate|assess|audit|bake|brainstorm|build|calculate|check|choose|code|compare|compose|condense|convert|cook|copyedit|create|debug|deploy|design|develop|diagnose|do|draw|draft|edit|evaluate|explain|explore|fact check|find|fix|generate|give|help|implement|improve|investigate|learn|list|load|localize|localise|look up|make|need|optimize|organize|outline|paint|plan|plot|polish|prepare|produce|proofread|prove|put together|quiz|recap|recommend|record|redesign|refactor|render|rephrase|research|respond|review|revise|rewrite|run|set up|shorten|show|solve|suggest|summarize|summarise|teach|test|tl dr|tldr|translate|troubleshoot|turn|update|use|verify|visualize|visualise|want|write";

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

/// Preload only the most directly requested work. Ambiguous or conversational
/// input defers to the model, which also handles other languages and follow-ups.
/// None disables the skill tool for this turn, including manual model calls.
pub fn select(prompt: &str) -> Option<Vec<&'static Skill>> {
    let visible = request_text(prompt);
    let words = visible.split_whitespace().collect::<Vec<_>>().join(" ");
    if first_of(&words, concat!(
        "no skills|no tools|without skills|without tools|disable skills|skip skills|",
        "do not use skills|don t use skills|dont use skills|do not use any skills|don t use any skills|",
        "do not use tools|don t use tools|do not use any tools|don t use any tools|never use skills|never use tools"
    )).is_some() {
        return None;
    }
    let mut result: Vec<&Skill> = Vec::new();
    for line in visible.lines().take(12) {
        let words = line
            .split_whitespace()
            .take(48)
            .collect::<Vec<_>>()
            .join(" ");
        let Some(start) = first_of(&words, ACTIONS) else {
            continue;
        };
        let lead = words[..start].trim();
        if !(lead.is_empty()
            || lead.split_whitespace().all(|w| {
                matches!(
                    w,
                    "please"
                        | "kindly"
                        | "can"
                        | "could"
                        | "will"
                        | "would"
                        | "you"
                        | "i"
                        | "we"
                        | "d"
                        | "like"
                        | "to"
                        | "let"
                        | "s"
                        | "me"
                        | "hi"
                        | "hello"
                        | "hey"
                        | "also"
                        | "now"
                        | "then"
                        | "just"
                        | "quickly"
                        | "how"
                        | "should"
                        | "a"
                        | "the"
                )
            }))
        {
            continue;
        }
        let task = &words[start..];
        let end = first_of(
            task,
            concat!(
                "don t|do not|dont|never|avoid|skip|without|rather than|no need|not a|not an|",
                "about|based on|according to|instead|regarding|using this|using the following|",
                "that says|that reads|that mentions|containing the text"
            ),
        )
        .unwrap_or(task.len());
        let task = task[..end].trim();
        if task.starts_with("explain what ")
            || task.starts_with("explain the meaning ")
            || task.starts_with("explain a ")
        {
            continue;
        }
        if task.starts_with("use ") || task.starts_with("load ") {
            let Some(skill_word) = position(task, "skill") else {
                continue;
            };
            // Prefer the longest complete name (e.g. creative writing over writing).
            let choice = SKILLS
                .iter()
                .filter(|s| {
                    position(task[..skill_word].trim(), &s.name.replace('_', " ")).is_some()
                })
                .max_by_key(|s| s.name.len());
            if let Some(guide) = choice.filter(|g| !result.iter().any(|s| s.name == g.name)) {
                result.push(guide);
            }
        } else {
            let mut matches = SKILLS
                .iter()
                .filter_map(|skill| {
                    let pos = first_of(task, skill.topics)?;
                    Some((pos, skill))
                })
                .collect::<Vec<_>>();
            matches.sort_by_key(|(pos, _)| *pos);
            for (_, skill) in matches {
                if !result.iter().any(|s| s.name == skill.name) {
                    result.push(skill);
                }
                if result.len() == 2 || matches!(skill.name, "summarization" | "translation") {
                    break;
                }
            }
        }
        if result.len() == 2 {
            break;
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn names(prompt: &str) -> Vec<&'static str> {
        select(prompt).unwrap().iter().map(|s| s.name).collect()
    }

    #[test]
    fn automatic_guides_are_bounded_and_task_specific() {
        for (prompt, expected) in [
            ("Design a landing page for a dentist", "design"),
            ("Build a website without JavaScript", "design"),
            (
                "Please build an accessible web app with a Python API",
                "accessibility",
            ),
            ("Can you debug my Rust component?", "debugging"),
            (
                "Prepare an Excel workbook for the sales team",
                "spreadsheets",
            ),
            ("Draft an email about the website", "email"),
            ("Write a story about an island", "creative_writing"),
            ("Translate this email into Spanish", "translation"),
            ("Load the product skill", "product"),
            ("Review this lease before I sign", "legal"),
            ("Create a game for my phone", "games"),
            ("Compare mortgage options", "finance"),
            ("Make me a workout plan", "fitness"),
        ] {
            assert_eq!(names(prompt).first(), Some(&expected), "{prompt}");
        }
        assert_eq!(
            names("Build an accessible website with a Python API. Create a spreadsheet."),
            vec!["accessibility", "design"]
        );
        assert_eq!(
            names("Summarize this report about a website"),
            vec!["summarization"]
        );
        for skill in SKILLS {
            assert_eq!(
                names(&format!("Use the {} skill", skill.name)),
                vec![skill.name]
            );
        }
    }

    #[test]
    fn skips_mentions_quotes_code_and_opt_outs() {
        for text in [
            "hello",
            "What is a landing page?",
            "My favorite app works!",
            "Do not build a site",
            "Build something without a website",
            "```\nCreate a website\n```",
            "> Create a website",
            "Read this: \"Write my essay\"",
            "Tell me about the design skill",
        ] {
            assert!(names(text).is_empty(), "{text}");
        }
        for text in [
            "Build a site. No skills please.",
            "Please don't use any tools. Write a story.",
        ] {
            assert!(select(text).is_none(), "{text}");
        }
    }
}
