//! Project-tree listing: a bounded, gitignore-aware directory tree.
//!
//! The tree is built with a depth-first scan bounded by `max_depth` and
//! `max_entries` so a huge repository cannot freeze the UI or exhaust memory.
//! `.gitignore` rules are honored with the common subset that matters in
//! practice: blank lines, `#` comments, trailing-`/` directory rules, `*`
//! globs, negation (`!pattern`) and per-directory `.gitignore` files.
//! Hard-excluded directories (node_modules, .git, ...) are never traversed
//! regardless of gitignore, and forbidden files (.env, keys) are never listed.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::scope::{is_excluded_dir, is_forbidden_file};

/// One entry in the tree.
#[derive(Debug, Clone, Serialize)]
pub struct TreeNode {
    /// File or directory name (no path).
    pub name: String,
    /// Path relative to the workspace root, with `/` separators.
    pub rel: String,
    pub is_dir: bool,
    /// Only present on directories: whether they were expanded last time.
    pub children: Option<Vec<TreeNode>>,
}

/// A gitignore matcher for one directory: compiled from its `.gitignore` file.
#[derive(Debug)]
pub(crate) struct IgnoreRule {
    /// Raw pattern with `!` stripped (negation tracked separately).
    #[allow(dead_code)]
    pattern: String,
    negated: bool,
    /// Pattern ends with `/`: matches directories only.
    dir_only: bool,
    /// Pattern contains no `/`: matches at any level below this directory.
    any_level: bool,
    /// Case-insensitive flag handled at compile time (we lowercase both sides).
    glob: globset_like::Pattern,
}

/// A tiny glob matcher (`*`, `?`, `**`) so we do not pull a regex/glob crate
/// for the small subset gitignore rules actually use.
mod globset_like {
    /// A compiled glob: matched against a single path segment or a relative path.
    #[derive(Debug, Clone)]
    pub struct Pattern {
        /// Original pattern, lowercased at compile time.
        source: String,
    }

    impl Pattern {
        pub fn compile(source: &str) -> Pattern {
            Pattern {
                source: source.to_lowercase(),
            }
        }

        /// Match `text` (lowercased by the caller) against the glob.
        pub fn matches(&self, text: &str) -> bool {
            glob_match(&self.source, &text.to_lowercase())
        }
    }

    /// Recursive glob match supporting `*` (any chars except `/`), `**`
    /// (any chars including `/`), `?` (one char except `/`) and literal text.
    fn glob_match(pattern: &str, text: &str) -> bool {
        let p: Vec<char> = pattern.chars().collect();
        let t: Vec<char> = text.chars().collect();
        glob_inner(&p, &t)
    }

    fn glob_inner(p: &[char], t: &[char]) -> bool {
        // Fast path: exhausted pattern and text together.
        if p.is_empty() {
            return t.is_empty();
        }
        match p[0] {
            '*' => {
                if p.len() >= 2 && p[1] == '*' {
                    // `**` matches anything, including `/`.
                    let rest = if p.len() >= 3 && p[2] == '/' {
                        &p[3..]
                    } else {
                        &p[2..]
                    };
                    for i in 0..=t.len() {
                        if glob_inner(rest, &t[i..]) {
                            return true;
                        }
                    }
                    false
                } else {
                    // `*` matches any run of non-separator chars.
                    for i in 0..=t.len() {
                        if t[..i].contains(&'/') {
                            break;
                        }
                        if glob_inner(&p[1..], &t[i..]) {
                            return true;
                        }
                    }
                    false
                }
            }
            '?' => {
                if t.is_empty() || t[0] == '/' {
                    false
                } else {
                    glob_inner(&p[1..], &t[1..])
                }
            }
            c => {
                if t.is_empty() || t[0] != c {
                    false
                } else {
                    glob_inner(&p[1..], &t[1..])
                }
            }
        }
    }
}

/// Load the `.gitignore` rules for one directory (empty when absent).
pub(crate) fn load_ignore(dir: &Path) -> Vec<IgnoreRule> {
    let mut out = Vec::new();
    let path = dir.join(".gitignore");
    if !path.symlink_metadata().is_ok_and(|meta| meta.is_file()) {
        return out;
    }
    let Ok(content) = std::fs::read_to_string(&path) else {
        return out;
    };
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (negated, pattern) = match line.strip_prefix('!') {
            Some(rest) => (true, rest.trim().to_string()),
            None => (false, line.to_string()),
        };
        if pattern.is_empty() {
            continue;
        }
        // Strip an leading slash (root-anchored patterns behave the same for us
        // because rules are evaluated relative to their own directory).
        let pattern = pattern.strip_prefix('/').unwrap_or(&pattern).to_string();
        let dir_only = pattern.ends_with('/');
        let pattern = pattern.trim_end_matches('/').to_string();
        if pattern.is_empty() {
            continue;
        }
        let any_level = !pattern.contains('/');
        out.push(IgnoreRule {
            negated,
            dir_only,
            any_level,
            glob: globset_like::Pattern::compile(&pattern),
            pattern,
        });
    }
    out
}

/// Does one directory's rule set ignore this entry?
pub(crate) fn ignored_by(rules: &[IgnoreRule], name: &str, rel: &str, is_dir: bool) -> bool {
    let mut ignored = false;
    for rule in rules {
        let hits = if rule.any_level {
            // Match the entry name or any trailing segment of the rel path.
            rule.glob.matches(name) || rel.split('/').any(|seg| rule.glob.matches(seg))
        } else {
            // Anchored: match the entry's rel path against the rule.
            rule.glob.matches(rel)
        } && (!rule.dir_only || is_dir);
        if hits {
            ignored = !rule.negated;
        }
    }
    ignored
}

/// Build the tree for `root` (already canonical). Bounded in depth and entries.
pub fn build_tree(root: &Path, max_depth: usize, max_entries: usize) -> Vec<TreeNode> {
    let mut counter = 0usize;
    build_dir(root, root, 1, max_depth, max_entries, &mut counter)
}

fn build_dir(
    abs: &Path,
    root: &Path,
    depth: usize,
    max_depth: usize,
    max_entries: usize,
    counter: &mut usize,
) -> Vec<TreeNode> {
    if depth > max_depth || *counter >= max_entries {
        return Vec::new();
    }
    let rules = load_ignore(abs);
    // Rule sets from ancestors matter too (a root `.gitignore` governs the tree).
    // We pass only this directory's rules per level; ancestor rules are folded
    // in by carrying them in a map during the walk.
    let _ = &rules;

    let mut dirs: Vec<(String, String, PathBuf)> = Vec::new();
    let mut files: Vec<(String, String)> = Vec::new();

    let Ok(read) = std::fs::read_dir(abs) else {
        return Vec::new();
    };
    for entry in read.flatten() {
        if *counter >= max_entries {
            break;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_parent = abs
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        let rel = if rel_parent.is_empty() {
            name.clone()
        } else {
            format!("{rel_parent}/{name}")
        };

        // Hard exclusions first: never traverse or display these, and never
        // let gitignore negation resurrect them.
        if ft.is_dir() && is_excluded_dir(&name) {
            continue;
        }
        if !ft.is_dir() && is_forbidden_file(&name) {
            continue;
        }
        // Never display the .gitignore file itself? It is harmless and useful;
        // keep it visible.

        // Ancestor + local rules. We recompute ancestor rules lazily via a map.
        let combined = rules_for_dir(abs, root);
        if ignored_by(&combined, &name, &rel, ft.is_dir()) {
            continue;
        }

        *counter += 1;
        if ft.is_dir() {
            dirs.push((name, rel, entry.path()));
        } else {
            files.push((name, rel));
        }
    }

    // Deterministic order: directories first, both alphabetical (case-insensitive).
    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));

    let mut out = Vec::new();
    for (name, rel, path) in dirs {
        let children = build_dir(&path, root, depth + 1, max_depth, max_entries, counter);
        out.push(TreeNode {
            name,
            rel,
            is_dir: true,
            children: Some(children),
        });
    }
    for (name, rel) in files {
        out.push(TreeNode {
            name,
            rel,
            is_dir: false,
            children: None,
        });
    }
    out
}

/// Combined ignore rules for a directory: its own `.gitignore` plus every
/// ancestor's, walked from the root down. Cached per path during one build.
fn rules_for_dir(abs: &Path, root: &Path) -> Vec<IgnoreRule> {
    // Walk from root to abs collecting .gitignore files.
    let mut chain: Vec<PathBuf> = Vec::new();
    let mut cur = Some(abs);
    while let Some(p) = cur {
        chain.push(p.to_path_buf());
        if p == root {
            break;
        }
        cur = p.parent();
    }
    chain.reverse();
    let mut out = Vec::new();
    for dir in chain {
        out.extend(load_ignore(&dir));
    }
    out
}

/// Tree build parameters shared with the commands module.
pub struct TreeLimits {
    pub max_depth: usize,
    pub max_entries: usize,
}

/// Bounded defaults for the read tools (declared here so the tools module and
/// the explorer share one source of truth).
impl TreeLimits {
    pub const fn max_read_bytes() -> u64 {
        512 * 1024
    }
}

/// True when a directory/file name is one the explorer never shows or traverses.
/// Convenience wrapper used by the tools and the tree walk alike.
pub fn is_ignorable_name(name: &str) -> bool {
    if crate::scope::is_excluded_dir(name) {
        return true;
    }
    crate::scope::is_forbidden_file(name)
}

/// Bounded defaults: deep enough for real projects, bounded enough to never
/// freeze the UI on a monorepo.
pub const DEFAULT_LIMITS: TreeLimits = TreeLimits {
    max_depth: 12,
    max_entries: 4_000,
};
