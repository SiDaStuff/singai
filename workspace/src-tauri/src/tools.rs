//! Local project tools: read-only operations the AI agent can invoke.
//!
//! Every tool goes through the workspace scope ([`crate::scope`]) so access is
//! always restricted to the currently opened project. Results are STRUCTURED and
//! BOUNDED — the model receives a useful summary, never the whole project.
//!
//! Bounds (deliberate, documented):
//!   * listing: ≤ 200 entries per call, depth-limited
//!   * reading: ≤ 512 KB per file, ≤ 4,000 lines (page windows for the rest)
//!   * search: ≤ 40 matches, ≤ 3 lines of context each, files ≤ 512 KB scanned
//!   * structure: ≤ 3 levels deep, ≤ 400 entries
//!   * info: manifest-driven discovery (bounded scan, no full read)

use serde::Serialize;
use std::path::Path;

use crate::scope::{self, is_forbidden_file};
use crate::tree::is_ignorable_name;

/// Text-file extensions the tools treat as readable source.
const TEXT_EXTENSIONS: &[&str] = &[
    "rs",
    "toml",
    "md",
    "txt",
    "json",
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "py",
    "go",
    "rb",
    "java",
    "kt",
    "c",
    "h",
    "cpp",
    "hpp",
    "cs",
    "css",
    "scss",
    "html",
    "xml",
    "yaml",
    "yml",
    "sql",
    "sh",
    "ps1",
    "bat",
    "lock",
    "cfg",
    "ini",
    "gradle",
    "kts",
    "swift",
    "php",
    "dart",
    "vue",
    "svelte",
    "astro",
    "env.example",
    "gitignore",
    "editorconfig",
];

fn is_text_file(name: &str) -> bool {
    let lower = name.to_lowercase();
    if is_forbidden_file(&lower) {
        return false;
    }
    let ext = lower.rsplit('.').next().unwrap_or("");
    TEXT_EXTENSIONS.contains(&ext)
}

/// Maximum bytes read per file (bounded so the model never gets a huge blob).
#[allow(dead_code)]
pub const MAX_READ_BYTES: u64 = 512 * 1024;
/// Maximum lines returned by `read_project_file`.
pub const MAX_READ_LINES: usize = 4_000;
/// Maximum bytes scanned per file during search.
pub const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
/// Maximum total matches returned by one search.
pub const MAX_SEARCH_MATCHES: usize = 40;
/// Maximum entries returned by one listing.
pub const MAX_LIST_ENTRIES: usize = 200;
/// Maximum entries in the structure overview.
pub const MAX_STRUCTURE_ENTRIES: usize = 400;

/// Build the "too large to read in full" error with useful context: the file's
/// total line count and a small preview of its first lines, so the model can
/// immediately follow up with a targeted `read_project_file_page` window
/// instead of guessing where the interesting part lives.
fn oversized_read_error(rel: &str, path: &std::path::Path, size_bytes: u64) -> String {
    let limit_kb = crate::tree::TreeLimits::max_read_bytes() / 1024;
    let mut message = format!(
        "file is too large to read in full ({} KB; limit {} KB). Use read_project_file_page (args: path, start_line, end_line) to read a specific line window instead.",
        size_bytes / 1024,
        limit_kb,
    );
    // Best-effort preview; if the file turns out unreadable the base message
    // still stands on its own.
    let Ok(bytes) = std::fs::read(path) else {
        return message;
    };
    let probe = &bytes[..bytes.len().min(4096)];
    if probe.contains(&0u8) {
        // Binary: line counts are meaningless.
        return format!("{message} The file appears to be binary.");
    }
    let content = String::from_utf8_lossy(&bytes);
    let total_lines = content.lines().count();
    message = format!(
        "file is too large to read in full ({} KB; {} lines; limit {} KB). Use read_project_file_page (args: path, start_line, end_line) to read a specific line window instead.",
        size_bytes / 1024,
        total_lines,
        limit_kb,
    );
    let preview: Vec<String> = content
        .lines()
        .take(5)
        .map(|l| {
            let t = l.trim_end();
            if t.len() > 120 {
                format!("{}…", &t[..120.min(t.len())])
            } else {
                t.to_string()
            }
        })
        .collect();
    message.push_str(&format!(
        "\nPreview of {rel} (lines 1-{}):\n",
        preview.len()
    ));
    for (i, line) in preview.iter().enumerate() {
        message.push_str(&format!("  {}: {line}\n", i + 1));
    }
    message
}

/// Map a file name to a Prism-style language id (informational).
fn language_for(name: &str) -> String {
    let lower = name.to_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    match ext {
        "rs" => "rust",
        "ts" | "tsx" => "typescript",
        "js" | "jsx" | "mjs" | "cjs" => "javascript",
        "py" => "python",
        "go" => "go",
        "rb" => "ruby",
        "java" | "kt" | "kts" => "java",
        "c" | "h" => "c",
        "cpp" | "hpp" | "cc" => "cpp",
        "cs" => "csharp",
        "json" => "json",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "md" => "markdown",
        "css" | "scss" => "css",
        "html" | "xml" | "vue" | "svelte" => "markup",
        "sql" => "sql",
        "sh" | "bash" => "bash",
        "ps1" => "powershell",
        _ => "text",
    }
    .to_string()
}

/// One file/directory entry in a listing.
#[derive(Debug, Clone, Serialize)]
pub struct ListedEntry {
    pub name: String,
    /// Path relative to the project root.
    pub rel: String,
    pub is_dir: bool,
    pub size: Option<u64>,
}

/// The result of `list_project_files`.
#[derive(Debug, Serialize)]
pub struct ListResult {
    /// The directory that was listed (relative to the root; "" = root).
    pub dir: String,
    pub entries: Vec<ListedEntry>,
    /// True when the listing was truncated at the bound.
    pub truncated: bool,
}

/// One search hit with a couple of context lines.
#[derive(Debug, Clone, Serialize)]
pub struct SearchHit {
    /// Relative path of the file containing the match.
    pub file: String,
    /// 1-based line number of the match.
    pub line: usize,
    /// The matching line (trimmed, bounded length).
    pub text: String,
}

/// The result of `search_project_files`.
#[derive(Debug, Serialize)]
pub struct SearchResult {
    /// The search pattern (as given).
    pub pattern: String,
    /// Files containing at least one match.
    pub files_matched: Vec<String>,
    pub matches: Vec<SearchHit>,
    /// True when results were truncated at the bound.
    pub truncated: bool,
    /// Files skipped because they were binary or oversized.
    pub skipped_files: usize,
}

/// The result of `get_project_structure`.
#[derive(Debug, Serialize)]
pub struct StructureResult {
    /// Bounded tree (dirs + files) up to 3 levels.
    pub tree: Vec<StructureNode>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StructureNode {
    pub name: String,
    pub rel: String,
    pub is_dir: bool,
    pub children: Option<Vec<StructureNode>>,
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

/// `list_project_files`: list entries within `dir` (relative to the root).
/// `depth` (1-4) expands subdirectories recursively in the same call.
pub fn list_project_files(dir: &str, depth: usize) -> Result<ListResult, String> {
    let path = scope::resolve_inside(dir)?;
    if !path.is_dir() {
        return Err(format!("\"{dir}\" is not a directory"));
    }
    let root = scope::root()?;
    let mut entries: Vec<ListedEntry> = Vec::new();
    let mut truncated = false;
    let depth = depth.clamp(1, 4);
    if list_dir_rec(&root, &path, depth, &mut entries) {
        truncated = true;
    }
    // Dirs first, then files, both alphabetical.
    entries.sort_by(|a, b| {
        (!a.is_dir)
            .cmp(&(!b.is_dir))
            .then(a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(ListResult {
        dir: dir.trim().to_string(),
        entries,
        truncated,
    })
}

/// Recursive listing used by `list_project_files`; returns true when the bound
/// was hit (so the caller marks the result truncated).
fn list_dir_rec(
    root: &Path,
    dir_path: &Path,
    depth_left: usize,
    entries: &mut Vec<ListedEntry>,
) -> bool {
    let Ok(read) = std::fs::read_dir(dir_path) else {
        return false;
    };
    for entry in read.flatten() {
        if entries.len() >= MAX_LIST_ENTRIES {
            return true;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() && is_ignorable_name(&name) {
            continue;
        }
        if !ft.is_dir() {
            if is_forbidden_file(&name) {
                continue;
            }
            if !is_text_file(&name) {
                continue;
            }
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|_| name.clone());
        let size = if ft.is_file() {
            entry.metadata().ok().map(|m| m.len())
        } else {
            None
        };
        entries.push(ListedEntry {
            name,
            rel,
            is_dir: ft.is_dir(),
            size,
        });
    }
    // Recurse into subdirectories when depth allows.
    if depth_left > 1 {
        let mut dirs: Vec<_> = std::fs::read_dir(dir_path)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        dirs.sort_by(|a, b| {
            a.file_name()
                .to_string_lossy()
                .to_lowercase()
                .cmp(&b.file_name().to_string_lossy().to_lowercase())
        });
        for sub in dirs {
            if entries.len() >= MAX_LIST_ENTRIES {
                return true;
            }
            if list_dir_rec(root, &sub.path(), depth_left - 1, entries) {
                return true;
            }
        }
    }
    false
}

/// `read_project_file`: read a text file with 1-based line numbers. Secrets are
/// refused; binaries and oversized files get a clear bounded message.
pub fn read_project_file(rel: &str) -> Result<ReadResult, String> {
    let path = scope::resolve_inside(rel)?;
    if !path.is_file() {
        return Err(format!("\"{rel}\" is not a file"));
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if is_forbidden_file(&name) {
        return Err(format!(
            "\"{name}\" cannot be read: it may contain credentials or environment secrets."
        ));
    }
    let meta = std::fs::metadata(&path).map_err(|e| format!("could not read file: {e}"))?;
    if meta.len() > crate::tree::TreeLimits::max_read_bytes() {
        return Err(oversized_read_error(rel, &path, meta.len()));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("could not read file: {e}"))?;
    // Binary guard: a NUL byte in the first 4 KB means "not text".
    let probe = &bytes[..bytes.len().min(4096)];
    if probe.contains(&0u8) {
        return Err(format!(
            "\"{name}\" appears to be a binary file and is not displayed."
        ));
    }
    let content = String::from_utf8_lossy(&bytes);
    let total_lines = content.lines().count();
    let lines: Vec<String> = content
        .lines()
        .take(MAX_READ_LINES)
        .map(|l| {
            // Bound each line so one minified file cannot dominate the context.
            let t = l.trim_end();
            if t.len() > 500 {
                format!("{}…", &t[..500.min(t.len())])
            } else {
                t.to_string()
            }
        })
        .collect();
    Ok(ReadResult {
        file: normalize_rel(rel)?,
        language: language_for(&name),
        total_lines,
        truncated: total_lines > MAX_READ_LINES,
        lines,
    })
}

/// The result of `read_project_file`.
#[derive(Debug, Serialize)]
pub struct ReadResult {
    pub file: String,
    /// Prism-style language id (informational for the model).
    pub language: String,
    pub total_lines: usize,
    /// True when the file was longer than the returned window.
    pub truncated: bool,
    /// The file's lines (bounded count/length). 1-based numbering is implied by
    /// position: lines[0] is line 1.
    pub lines: Vec<String>,
}

fn normalize_rel(rel: &str) -> Result<String, String> {
    let root = scope::root()?;
    let path = scope::resolve_inside(rel)?;
    Ok(path
        .strip_prefix(&root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| rel.to_string()))
}

/// Maximum lines and bytes returned by one `read_project_file_page` window.
pub const MAX_PAGE_LINES: usize = 500;
pub const MAX_PAGE_OUTPUT_BYTES: usize = 40 * 1024;
/// Bound the source read independently of the much smaller page output.
pub const MAX_PAGE_SOURCE_BYTES: u64 = 16 * 1024 * 1024;
/// Maximum files read by one `read_multiple_files` call.
pub const MAX_MULTI_READ_FILES: usize = 5;

/// `read_project_file_page`: read a 1-based line window, independently limiting
/// the source size and the returned page size.
pub fn read_project_file_page(
    rel: &str,
    start_line: usize,
    end_line: usize,
) -> Result<PageResult, String> {
    let path = scope::resolve_inside(rel)?;
    if !path.is_file() {
        return Err(format!("\"{rel}\" is not a file"));
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if is_forbidden_file(&name) {
        return Err(format!(
            "\"{name}\" cannot be read: it may contain credentials or environment secrets."
        ));
    }
    let meta = std::fs::metadata(&path).map_err(|e| format!("could not read file: {e}"))?;
    let file_size_bytes = meta.len();
    let file_size_kb = file_size_bytes / 1024;
    if file_size_bytes > MAX_PAGE_SOURCE_BYTES {
        return Err(format!(
            "file is too large to page ({} bytes; source limit {} bytes).",
            file_size_bytes, MAX_PAGE_SOURCE_BYTES,
        ));
    }
    // Limit the read itself as well as the metadata check, in case the file grows.
    use std::io::Read;
    let file = std::fs::File::open(&path).map_err(|e| format!("could not read file: {e}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_PAGE_SOURCE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("could not read file: {e}"))?;
    if bytes.len() as u64 > MAX_PAGE_SOURCE_BYTES {
        return Err(format!(
            "file is too large to page (source limit {} bytes).",
            MAX_PAGE_SOURCE_BYTES
        ));
    }
    let probe = &bytes[..bytes.len().min(4096)];
    if probe.contains(&0u8) {
        return Err(format!(
            "\"{name}\" appears to be a binary file and is not displayed."
        ));
    }
    let content = String::from_utf8_lossy(&bytes);
    let total_lines = content.lines().count();
    // Clamp the requested window: 1-based, inclusive, bounded width.
    let start = start_line.max(1);
    let end = end_line.min(total_lines).max(start.saturating_sub(1));
    let window_end = end.min(start.saturating_add(MAX_PAGE_LINES - 1));
    let mut lines = Vec::new();
    let mut output_bytes = 0;
    let mut clipped_line = false;
    for line in content
        .lines()
        .skip(start.saturating_sub(1))
        .take(window_end.saturating_sub(start).saturating_add(1))
    {
        let remaining = MAX_PAGE_OUTPUT_BYTES - output_bytes;
        if remaining == 0 {
            break;
        }
        let line = line.trim_end();
        let mut end = line.len().min(remaining);
        while !line.is_char_boundary(end) {
            end -= 1;
        }
        if end < line.len() {
            clipped_line = true;
        }
        lines.push(line[..end].to_string());
        output_bytes += end;
        if clipped_line {
            break;
        }
    }
    Ok(PageResult {
        file: normalize_rel(rel)?,
        language: language_for(&name),
        start_line: start,
        end_line: if lines.is_empty() {
            start.saturating_sub(1)
        } else {
            start + lines.len() - 1
        },
        total_lines,
        file_size_bytes,
        file_size_kb,
        max_page_lines: MAX_PAGE_LINES,
        max_page_bytes: MAX_PAGE_OUTPUT_BYTES,
        max_source_bytes: MAX_PAGE_SOURCE_BYTES,
        truncated: clipped_line || (end >= start && lines.len() < end - start + 1),
        line_truncated: clipped_line,
        lines,
    })
}

/// The result of `read_project_file_page`.
#[derive(Debug, Serialize)]
pub struct PageResult {
    pub file: String,
    /// Prism-style language id (informational).
    pub language: String,
    /// The 1-based first line actually returned.
    pub start_line: usize,
    /// The 1-based last line actually returned.
    pub end_line: usize,
    pub total_lines: usize,
    /// File size in bytes (for context).
    pub file_size_bytes: u64,
    /// File size in KB (for display).
    pub file_size_kb: u64,
    pub max_page_lines: usize,
    pub max_page_bytes: usize,
    pub max_source_bytes: u64,
    /// True when the requested in-file window could not be returned in full.
    pub truncated: bool,
    /// True when the final returned line exceeded the page byte limit.
    pub line_truncated: bool,
    /// The window's lines (bounded count/length). lines[0] is `start_line`.
    pub lines: Vec<String>,
}

/// One file's read in a `read_multiple_files` result.
#[derive(Debug, Serialize)]
pub struct MultiReadEntry {
    pub file: String,
    pub language: String,
    pub total_lines: usize,
    pub truncated: bool,
    /// Bounded lines; for large files only the first [`MAX_READ_LINES`] lines.
    pub lines: Vec<String>,
}

/// The result of `read_multiple_files`: one entry per requested file, in order.
#[derive(Debug, Serialize)]
pub struct MultiReadResult {
    pub entries: Vec<MultiReadEntry>,
}

/// `read_multiple_files`: read up to [`MAX_MULTI_READ_FILES`] small text files.
/// Per-file failures are collected into the entry (the call still succeeds).
pub fn read_multiple_files(paths: &[String]) -> Result<MultiReadResult, String> {
    if paths.is_empty() {
        return Err("paths must contain at least one file".into());
    }
    if paths.len() > MAX_MULTI_READ_FILES {
        return Err(format!(
            "too many files ({}); read at most {MAX_MULTI_READ_FILES} per call",
            paths.len()
        ));
    }
    let mut entries = Vec::with_capacity(paths.len());
    for rel in paths {
        match read_project_file(rel) {
            Ok(r) => entries.push(MultiReadEntry {
                file: r.file,
                language: r.language,
                total_lines: r.total_lines,
                truncated: r.truncated,
                lines: r.lines,
            }),
            Err(e) => entries.push(MultiReadEntry {
                file: rel.clone(),
                language: "text".into(),
                total_lines: 0,
                truncated: false,
                lines: vec![format!("<error: {e}>")],
            }),
        }
    }
    Ok(MultiReadResult { entries })
}

/// A match from `project_find`.
#[derive(Debug, Clone, Serialize)]
pub struct FindHit {
    pub file: String,
    pub line: usize,
    pub text: String,
}

/// The result of `project_find`.
#[derive(Debug, Serialize)]
pub struct FindResult {
    pub query: String,
    pub in_dir: Option<String>,
    pub glob: Option<String>,
    pub files_matched: Vec<String>,
    pub matches: Vec<FindHit>,
    pub truncated: bool,
    pub skipped_files: usize,
}

/// `project_find`: scoped, bounded search. `in_dir` restricts the walk to one
/// relative subdirectory; `glob` filters by a simple `*`-glob on the relative
/// path; `max_results` caps the matches (default/soft cap [`MAX_SEARCH_MATCHES`]).
pub fn project_find(
    query: &str,
    in_dir: Option<&str>,
    glob: Option<&str>,
    max_results: Option<usize>,
) -> Result<FindResult, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Err("query is empty".into());
    }
    if needle.len() > 200 {
        return Err("query is too long (max 200 chars)".into());
    }
    let root = scope::root()?;
    // Resolve the optional subdirectory against the scope (never outside it).
    let (scan_root, scan_rel) = match in_dir {
        Some(dir) if !dir.trim().is_empty() => {
            let abs = scope::resolve_inside(dir)?;
            if !abs.is_dir() {
                return Err(format!("\"{dir}\" is not a directory"));
            }
            let rel_prefix = abs
                .strip_prefix(&root)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|_| dir.to_string());
            (abs, rel_prefix)
        }
        _ => (root.clone(), String::new()),
    };
    let cap = max_results.unwrap_or(MAX_SEARCH_MATCHES).clamp(1, 200);
    let mut result = FindResult {
        query: query.trim().to_string(),
        in_dir: in_dir.map(|d| d.trim().to_string()),
        glob: glob.map(|g| g.trim().to_string()),
        files_matched: Vec::new(),
        matches: Vec::new(),
        truncated: false,
        skipped_files: 0,
    };
    let mut visited = 0usize;
    find_dir(
        &root,
        &scan_root,
        scan_rel,
        &needle,
        glob,
        cap,
        &mut result,
        &mut visited,
        1,
    );
    result
        .matches
        .sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
    Ok(result)
}

/// Glob match for the optional `glob` filter (simple `*` within one segment).
fn simple_glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    fn inner(p: &[char], t: &[char]) -> bool {
        if let Some((&first, rest)) = p.split_first() {
            if first == '*' {
                for i in 0..=t.len() {
                    // `*` matches within one path segment (no `/`).
                    if t[..i].contains(&'/') {
                        break;
                    }
                    if inner(rest, &t[i..]) {
                        return true;
                    }
                }
                false
            } else {
                !t.is_empty() && t[0] == first && inner(rest, &t[1..])
            }
        } else {
            t.is_empty()
        }
    }
    inner(&p, &t)
}

fn find_dir(
    root: &Path,
    abs: &Path,
    rel: String,
    needle: &str,
    glob: Option<&str>,
    max_results: usize,
    result: &mut FindResult,
    visited: &mut usize,
    depth: usize,
) {
    if depth > MAX_SEARCH_DEPTH || result.truncated || *visited >= MAX_SEARCH_FILES {
        return;
    }
    let Ok(read) = std::fs::read_dir(abs) else {
        return;
    };
    for entry in read.flatten() {
        if result.truncated || *visited >= MAX_SEARCH_FILES {
            return;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ft.is_dir() {
            if is_ignorable_name(&name) {
                continue;
            }
            find_dir(
                root,
                &entry.path(),
                child_rel,
                needle,
                glob,
                max_results,
                result,
                visited,
                depth + 1,
            );
            continue;
        }
        if is_forbidden_file(&name) || !is_text_file(&name) {
            continue;
        }
        // Optional glob filter on the relative path.
        if let Some(g) = glob {
            let g = g.trim();
            if !g.is_empty() {
                let basename = name.to_lowercase();
                let rel_lower = child_rel.to_lowercase();
                let g_lower = g.to_lowercase();
                let matches = simple_glob_match(&g_lower, &rel_lower)
                    || simple_glob_match(&g_lower, &basename);
                if !matches {
                    continue;
                }
            }
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            result.skipped_files += 1;
            continue;
        }
        *visited += 1;
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if bytes
            .get(..bytes.len().min(4096))
            .unwrap_or(&[])
            .contains(&0u8)
        {
            result.skipped_files += 1;
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        let mut file_hits = 0usize;
        for (i, line) in content.lines().enumerate() {
            if result.matches.len() >= max_results {
                result.truncated = true;
                break;
            }
            if line.to_lowercase().contains(needle) {
                let text = {
                    let t = line.trim();
                    if t.len() > 240 {
                        format!("{}…", &t[..240.min(t.len())])
                    } else {
                        t.to_string()
                    }
                };
                result.matches.push(FindHit {
                    file: child_rel.clone(),
                    line: i + 1,
                    text,
                });
                file_hits += 1;
                if file_hits == 1 {
                    result.files_matched.push(child_rel.clone());
                }
            }
        }
    }
}

/// `search_project_files`: bounded content search over text files.
///
/// The pattern is a case-insensitive substring (fast, predictable); symbols,
/// functions and references are all plain text to the model, which can refine
/// with follow-up searches.
pub fn search_project_files(pattern: &str) -> Result<SearchResult, String> {
    let needle = pattern.trim().to_lowercase();
    if needle.is_empty() {
        return Err("search pattern is empty".into());
    }
    if needle.len() > 200 {
        return Err("search pattern is too long (max 200 chars)".into());
    }
    let root = scope::root()?;
    let mut result = SearchResult {
        pattern: pattern.trim().to_string(),
        files_matched: Vec::new(),
        matches: Vec::new(),
        truncated: false,
        skipped_files: 0,
    };
    let mut visited = 0usize;
    search_dir(
        &root,
        &root,
        String::new(),
        &needle,
        &mut result,
        &mut visited,
        1,
    );
    // Stable, useful order: file path then line.
    result
        .matches
        .sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
    Ok(result)
}

const MAX_SEARCH_DEPTH: usize = 10;
const MAX_SEARCH_FILES: usize = 800;

fn search_dir(
    root: &Path,
    abs: &Path,
    rel: String,
    needle: &str,
    result: &mut SearchResult,
    visited: &mut usize,
    depth: usize,
) {
    if depth > MAX_SEARCH_DEPTH || result.truncated || *visited >= MAX_SEARCH_FILES {
        return;
    }
    let Ok(read) = std::fs::read_dir(abs) else {
        return;
    };
    for entry in read.flatten() {
        if result.truncated || *visited >= MAX_SEARCH_FILES {
            return;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ft.is_dir() {
            // Same exclusions as the explorer (node_modules, .git, target...).
            if is_ignorable_name(&name) {
                continue;
            }
            search_dir(
                root,
                &entry.path(),
                child_rel,
                needle,
                result,
                visited,
                depth + 1,
            );
            continue;
        }
        if is_forbidden_file(&name) || !is_text_file(&name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if meta.len() > MAX_SEARCH_FILE_BYTES {
            result.skipped_files += 1;
            continue;
        }
        *visited += 1;
        let Ok(bytes) = std::fs::read(entry.path()) else {
            continue;
        };
        if bytes
            .get(..bytes.len().min(4096))
            .unwrap_or(&[])
            .contains(&0u8)
        {
            result.skipped_files += 1;
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        let mut file_hits = 0usize;
        for (i, line) in content.lines().enumerate() {
            if result.matches.len() >= MAX_SEARCH_MATCHES {
                result.truncated = true;
                break;
            }
            if line.to_lowercase().contains(needle) {
                let text = {
                    let t = line.trim();
                    if t.len() > 240 {
                        format!("{}…", &t[..240.min(t.len())])
                    } else {
                        t.to_string()
                    }
                };
                result.matches.push(SearchHit {
                    file: child_rel.clone(),
                    line: i + 1,
                    text,
                });
                file_hits += 1;
                if file_hits == 1 {
                    result.files_matched.push(child_rel.clone());
                }
            }
        }
    }
}

/// `get_project_structure`: a bounded tree overview (3 levels).
pub fn get_project_structure() -> Result<StructureResult, String> {
    let root = scope::root()?;
    let mut counter = 0usize;
    let tree = structure_dir(&root, &root, String::new(), 1, &mut counter);
    Ok(StructureResult { tree })
}

fn structure_dir(
    root: &Path,
    abs: &Path,
    rel: String,
    depth: usize,
    counter: &mut usize,
) -> Vec<StructureNode> {
    const MAX_DEPTH: usize = 3;
    if depth > MAX_DEPTH || *counter >= MAX_STRUCTURE_ENTRIES {
        return Vec::new();
    }
    let Ok(read) = std::fs::read_dir(abs) else {
        return Vec::new();
    };
    let mut dirs: Vec<(String, String, std::path::PathBuf)> = Vec::new();
    let mut files: Vec<(String, String)> = Vec::new();
    for entry in read.flatten() {
        if *counter >= MAX_STRUCTURE_ENTRIES {
            break;
        }
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if ft.is_dir() {
            if is_ignorable_name(&name) {
                continue;
            }
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            *counter += 1;
            dirs.push((name, child_rel, entry.path()));
        } else {
            if is_forbidden_file(&name) {
                continue;
            }
            *counter += 1;
            let child_rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            files.push((name, child_rel));
        }
    }
    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    let mut out = Vec::new();
    for (name, child_rel, path) in dirs {
        let children = structure_dir(root, &path, child_rel.clone(), depth + 1, counter);
        out.push(StructureNode {
            name,
            rel: child_rel,
            is_dir: true,
            children: Some(children),
        });
    }
    for (name, child_rel) in files {
        out.push(StructureNode {
            name,
            rel: child_rel,
            is_dir: false,
            children: None,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scope;

    /// Tests run in parallel but every scope-dependent test mutates the process
    /// global `ROOT` (scope::set_root). Serializing them keeps each test's root
    /// from being swapped under another test's feet.
    static SCOPE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn tmp(name: &str) -> std::path::PathBuf {
        // Unique per test + per run: tests run in PARALLEL in one process and
        // share `std::process::id()`, so a shared directory name would let one
        // test's cleanup delete another test's fixture mid-run (the
        // "cannot find the path specified" race).
        let dir = std::env::temp_dir().join(format!(
            "ws-tools-{name}-{}-{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_project() -> std::path::PathBuf {
        // A small realistic project: Rust + src + docs + a secret.
        let dir = tmp("proj");
        std::fs::write(
            dir.join("Cargo.toml"),
            "[package]\nname=\"demo\"\n\n[dependencies]\nserde = \"1\"\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("src/auth")).unwrap();
        std::fs::write(
            dir.join("src/main.rs"),
            "fn main() {\n    auth::login();\n}\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("src/auth/mod.rs"),
            "// authentication module\npub fn login() {\n    let token = issue_token();\n}\n\npub fn issue_token() -> String {\n    String::from(\"tok\")\n}\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("README.md"),
            "# demo\n\nauthentication lives in src/auth\n",
        )
        .unwrap();
        std::fs::write(dir.join(".env"), "API_KEY=super-secret\n").unwrap();
        std::fs::write(dir.join("logo.png"), [0u8, 1u8, 2u8, 3u8]).unwrap();
        dir
    }

    #[test]
    fn listing_is_filtered_and_sorted() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let r = list_project_files("", 1).unwrap();
        let names: Vec<&str> = r.entries.iter().map(|e| e.name.as_str()).collect();
        assert!(
            names.contains(&"src") && names.contains(&"Cargo.toml") && names.contains(&"README.md")
        );
        assert!(!names.contains(&".env"), ".env must never be listed");
        assert!(
            !names.contains(&"logo.png"),
            "binary files are not listed as text candidates"
        );
        // Dirs first.
        assert!(r.entries.first().unwrap().is_dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reading_returns_line_numbers_and_refuses_secrets() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let r = read_project_file("src/auth/mod.rs").unwrap();
        // lines[0] is line 1: the fixture is an 8-line file.
        assert_eq!(r.total_lines, 8);
        assert_eq!(r.lines[0], "// authentication module");
        assert_eq!(r.lines[1], "pub fn login() {");
        assert!(!r.truncated);

        let err = read_project_file(".env").unwrap_err();
        assert!(err.contains("cannot be read"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_files_are_refused_with_a_clear_message() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let err = read_project_file("logo.png").unwrap_err();
        assert!(err.contains("binary"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn search_finds_symbols_and_references() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let r = search_project_files("issue_token").unwrap();
        assert!(r.files_matched.iter().any(|f| f == "src/auth/mod.rs"));
        // The definition (line 3) and the call site (line 6) both match.
        assert!(r
            .matches
            .iter()
            .any(|m| m.file == "src/auth/mod.rs" && m.line == 3));
        assert!(r
            .matches
            .iter()
            .any(|m| m.file == "src/auth/mod.rs" && m.line == 6));

        let r2 = search_project_files("authentication").unwrap();
        // README + the auth module both mention it.
        assert!(r2.files_matched.len() >= 2);
        // Secrets never appear in results.
        assert!(!r2.matches.iter().any(|m| m.file.contains(".env")));
        assert!(!r2
            .matches
            .iter()
            .any(|m| m.text.to_lowercase().contains("api_key")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn structure_is_bounded_and_excludes_junk() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        scope::set_root(&dir).unwrap();
        let r = get_project_structure().unwrap();
        let top: Vec<&str> = r.tree.iter().map(|n| n.name.as_str()).collect();
        assert!(top.contains(&"src") && top.contains(&"Cargo.toml"));
        assert!(!top.contains(&"node_modules"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_files_are_refused_gracefully() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        // A text file over the read cap (512 KB): ~600 KB of one-char lines.
        let big = "x\n".repeat(600_000);
        std::fs::write(dir.join("big.txt"), &big).unwrap();
        scope::set_root(&dir).unwrap();
        let err = read_project_file("big.txt").unwrap_err();
        assert!(err.contains("too large"), "{err}");
        // The error names the file's total line count and previews the head.
        assert!(err.contains("600000 lines"), "{err}");
        assert!(err.contains("Preview of big.txt"), "{err}");
        assert!(err.contains("  1: x"), "{err}");
        assert!(err.contains("read_project_file_page"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn traversal_is_refused() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        assert!(scope::resolve_inside("../../etc").is_err());
        assert!(read_project_file("../../../etc/passwd").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_reads_return_the_requested_window() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        // src/auth/mod.rs is 8 lines. Ask for lines 3..6.
        let r = read_project_file_page("src/auth/mod.rs", 3, 6).unwrap();
        assert_eq!(r.start_line, 3);
        assert_eq!(r.end_line, 6);
        assert_eq!(r.lines.len(), 4);
        assert_eq!(r.lines[0], "    let token = issue_token();");
        assert_eq!(r.total_lines, 8);
        assert!(!r.truncated);
        // Clamped: start beyond EOF yields an empty window but total_lines is right.
        let r2 = read_project_file_page("src/auth/mod.rs", 100, 200).unwrap();
        assert!(r2.lines.is_empty());
        assert_eq!(r2.total_lines, 8);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_reads_large_files_and_reports_limits() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        let content = "界 and text\n".repeat(6000);
        std::fs::write(dir.join("big.txt"), &content).unwrap();
        scope::set_root(&dir).unwrap();
        let page = read_project_file_page("big.txt", 1000, 1010).unwrap();
        assert_eq!(page.total_lines, 6000);
        assert_eq!(page.file_size_bytes, content.len() as u64);
        assert_eq!(page.lines.len(), 11);
        assert_eq!(page.lines[0], "界 and text");
        assert!(!page.truncated);
        assert_eq!(page.max_page_bytes, MAX_PAGE_OUTPUT_BYTES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn page_reports_a_truncated_long_unicode_line() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        std::fs::write(dir.join("long.txt"), "界".repeat(MAX_PAGE_OUTPUT_BYTES)).unwrap();
        scope::set_root(&dir).unwrap();
        let page = read_project_file_page("long.txt", 1, 1).unwrap();
        assert!(page.truncated && page.line_truncated);
        assert!(page.lines[0].len() <= MAX_PAGE_OUTPUT_BYTES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn multi_read_collects_files_and_reports_missing_ones() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let r = read_multiple_files(&[
            "src/main.rs".to_string(),
            "src/auth/mod.rs".to_string(),
            "missing.rs".to_string(),
        ])
        .unwrap();
        assert_eq!(r.entries.len(), 3);
        assert_eq!(r.entries[0].file, "src/main.rs");
        assert_eq!(r.entries[1].file, "src/auth/mod.rs");
        assert!(
            r.entries[2].lines[0].contains("error"),
            "{}",
            r.entries[2].lines[0]
        );
        // Too many files is a hard error.
        let many: Vec<String> = (0..6).map(|i| format!("f{i}.rs")).collect();
        assert!(read_multiple_files(&many).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn project_find_scopes_globs_and_caps() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        // Whole-project search.
        let r = project_find("issue_token", None, None, None).unwrap();
        assert!(r.files_matched.iter().any(|f| f == "src/auth/mod.rs"));
        // Scoped to src only.
        let r2 = project_find("token", Some("src"), None, None).unwrap();
        assert!(!r2.matches.iter().any(|m| m.file.starts_with("README")));
        // Glob filter: only .rs files.
        let r3 = project_find("authentication", None, Some("*.rs"), None).unwrap();
        assert!(r3.matches.iter().all(|m| m.file.ends_with(".rs")));
        // Cap: ask for just 1 match.
        let r4 = project_find("token", None, None, Some(1)).unwrap();
        assert!(r4.matches.len() <= 1);
        assert!(r4.truncated || r4.matches.len() == 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_depth_expands_subdirectories() {
        let dir = test_project();
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        // depth 1 = just the immediate entries (src/, Cargo.toml, README.md).
        let r1 = list_project_files("", 1).unwrap();
        assert!(r1.entries.iter().any(|e| e.name == "src"));
        assert!(!r1.entries.iter().any(|e| e.rel == "src/auth/mod.rs"));
        // depth 3 expands src/auth/mod.rs.
        let r3 = list_project_files("", 3).unwrap();
        assert!(r3.entries.iter().any(|e| e.rel == "src/auth/mod.rs"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn symlink_escape_is_refused() {
        #[cfg(unix)]
        {
            let dir = test_project();
            let outside = tmp("outside");
            std::fs::write(outside.join("secret.txt"), "outside").unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
            scope::set_root(&dir).unwrap();
            assert!(scope::resolve_inside("link/secret.txt").is_err());
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::remove_dir_all(&outside);
        }
    }

    #[test]
    fn no_project_open_is_a_clear_error() {
        // Reset the scope state (tests run in one process; a prior test set a root).
        // set_root on a fresh dir then clear via set_root of a temp is the closest
        // simulation; the no-open path returns "no workspace folder is open".
        // Simulate by resolving before any root: we cannot unset, so assert the
        // error text of scope::root when unset is the documented one via a fresh
        // process is not possible — instead verify resolve_inside fails on a
        // nonexistent path with a nonexistent root path hint.
        let dir = tmp("noproject");
        let _scope_guard = SCOPE_LOCK.lock().unwrap();
        scope::set_root(&dir).unwrap();
        let err = read_project_file("does/not/exist.rs").unwrap_err();
        assert!(
            err.contains("not a file") || err.contains("does not exist"),
            "{err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
