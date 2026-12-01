//! Local, run-scoped undo journal. Snapshots never leave the desktop process.
//! Revert compares the current bytes with the recorded after-image first.
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_SNAPSHOT: usize = 2 * 1024 * 1024;
const MAX_JOURNAL: usize = 32 * 1024 * 1024;

#[derive(Clone, Serialize)]
pub struct Change {
    pub id: String,
    pub run_id: String,
    pub path: String,
    pub status: String,
    pub start_line: usize,
    pub removed: usize,
    pub added: usize,
    pub before: String,
    pub after: String,
    pub preview_truncated: bool,
}
struct Entry {
    change: Change,
    root: PathBuf,
    path: PathBuf,
    before: Option<String>,
    after: Option<String>,
}
#[derive(Default)]
struct Journal {
    entries: Vec<Entry>,
    next: u64,
}
static JOURNAL: OnceLock<Mutex<Journal>> = OnceLock::new();
fn journal() -> &'static Mutex<Journal> {
    JOURNAL.get_or_init(Mutex::default)
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
        Ok(m) => {
            if !m.is_file() || m.len() > MAX_SNAPSHOT as u64 {
                return Err("reviewable edits require a UTF-8 file no larger than 2 MB".into());
            }
            std::fs::read_to_string(path)
                .map(Some)
                .map_err(|e| e.to_string())
        }
    }
}
fn write(path: &Path, value: &Option<String>) -> Result<(), String> {
    match value {
        Some(text) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            std::fs::write(path, text).map_err(|e| e.to_string())
        }
        None => std::fs::remove_file(path).map_err(|e| e.to_string()),
    }
}
fn preview(text: &str) -> (String, bool) {
    let mut end = text.len().min(32 * 1024);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), end < text.len())
}
fn describe(
    before: &Option<String>,
    after: &Option<String>,
) -> (usize, usize, usize, String, String, bool) {
    let a: Vec<_> = before
        .as_deref()
        .unwrap_or("")
        .split_inclusive('\n')
        .collect();
    let b: Vec<_> = after
        .as_deref()
        .unwrap_or("")
        .split_inclusive('\n')
        .collect();
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let old = &a[prefix..a.len() - suffix];
    let new = &b[prefix..b.len() - suffix];
    let (old_text, cut_a) = preview(&old.concat());
    let (new_text, cut_b) = preview(&new.concat());
    (
        prefix + 1,
        old.len(),
        new.len(),
        old_text,
        new_text,
        cut_a || cut_b,
    )
}

/// Hold the journal lock through read/validate/write/record so agent edits cannot
/// interleave with undo. `transform` MUST fail before returning on invalid input.
pub fn mutate<F>(root: PathBuf, path: PathBuf, run: String, transform: F) -> Result<Change, String>
where
    F: FnOnce(Option<String>) -> Result<Option<String>, String>,
{
    if run.trim().is_empty() || run.len() > 512 {
        return Err("missing or invalid review run".into());
    }
    let mut j = journal().lock().map_err(|_| "edit journal unavailable")?;
    let before = read(&path)?;
    let after = transform(before.clone())?;
    if before == after {
        return Err("the requested edit makes no change".into());
    }
    let size = |s: &Option<String>| s.as_ref().map_or(0, String::len);
    if size(&after) > MAX_SNAPSHOT {
        return Err("reviewable edits are limited to 2 MB".into());
    }
    let used: usize = j
        .entries
        .iter()
        .map(|e| size(&e.before) + size(&e.after))
        .sum();
    if used + size(&before) + size(&after) > MAX_JOURNAL {
        return Err("edit review storage is full; Keep or Revert pending edits first".into());
    }
    let (start_line, removed, added, old, new, preview_truncated) = describe(&before, &after);
    j.next += 1;
    let change = Change {
        id: format!("edit-{}", j.next),
        run_id: run,
        path: path
            .strip_prefix(&root)
            .map_err(|_| "path outside workspace")?
            .to_string_lossy()
            .replace('\\', "/"),
        status: "pending".into(),
        start_line,
        removed,
        added,
        before: old,
        after: new,
        preview_truncated,
    };
    write(&path, &after)?;
    j.entries.push(Entry {
        change: change.clone(),
        root,
        path,
        before,
        after,
    });
    Ok(change)
}

pub fn list(root: &Path, scope: &str) -> Result<Vec<Change>, String> {
    let j = journal().lock().map_err(|_| "edit journal unavailable")?;
    Ok(j.entries
        .iter()
        .filter(|e| e.root == root && e.change.run_id.starts_with(scope))
        .map(|e| e.change.clone())
        .collect())
}

pub fn review(
    root: &Path,
    run: &str,
    ids: Option<Vec<String>>,
    action: &str,
) -> Result<(), String> {
    if action != "keep" && action != "revert" {
        return Err("invalid review action".into());
    }
    let mut j = journal().lock().map_err(|_| "edit journal unavailable")?;
    let indices: Vec<usize> = j
        .entries
        .iter()
        .enumerate()
        .filter(|(_, e)| {
            e.root == root
                && e.change.run_id == run
                && e.change.status == "pending"
                && ids.as_ref().map_or(true, |ids| ids.contains(&e.change.id))
        })
        .map(|(i, _)| i)
        .collect();
    if indices.is_empty() {
        return Err("no pending edits in this run".into());
    }
    if let Some(ids) = &ids {
        if ids.len() != indices.len() {
            return Err("an edit is no longer pending in this run".into());
        }
    }
    if action == "revert" {
        let mut simulated: HashMap<PathBuf, Option<String>> = HashMap::new();
        // Preflight the ENTIRE batch before modifying any file. A newer edit to
        // the same file (even in another run) makes an older undo fail closed.
        for &i in indices.iter().rev() {
            let e = &j.entries[i];
            let resolved = crate::scope::resolve_writable_in(&e.root, &e.change.path)?;
            if resolved != e.path {
                return Err("file location changed; refusing to revert".into());
            }
            let current = match simulated.get(&e.path) {
                Some(v) => v.clone(),
                None => read(&e.path)?,
            };
            if current != e.after {
                return Err(format!(
                    "{} changed after this edit; revert newer edits first or review manually",
                    e.change.path
                ));
            }
            simulated.insert(e.path.clone(), e.before.clone());
        }
    }
    for i in indices.into_iter().rev() {
        let e = &mut j.entries[i];
        if action == "revert" {
            write(&e.path, &e.before)?;
        }
        e.change.status = if action == "keep" { "kept" } else { "reverted" }.into();
        e.before = None;
        e.after = None;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn journal_reverts_own_edits_and_refuses_drift() {
        let root = std::env::temp_dir().join(format!("sing-review-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let path = root.join("main.txt");
        std::fs::write(&path, "original\n").unwrap();
        let a = mutate(root.clone(), path.clone(), "test:run".into(), |_| {
            Ok(Some("changed\n".into()))
        })
        .unwrap();
        assert_eq!((a.start_line, a.added, a.removed), (1, 1, 1));
        std::fs::write(&path, "user work\n").unwrap();
        assert!(review(&root, "test:run", None, "revert").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "user work\n");
        std::fs::write(&path, "changed\n").unwrap();
        mutate(root.clone(), path.clone(), "test:run".into(), |_| {
            Ok(Some("second\n".into()))
        })
        .unwrap();
        assert!(review(&root, "test:run", Some(vec![a.id]), "revert").is_err());
        review(&root, "test:run", None, "revert").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original\n");
        let fresh = root.join("new.txt");
        mutate(root.clone(), fresh.clone(), "test:new".into(), |_| {
            Ok(Some("new\n".into()))
        })
        .unwrap();
        review(&root, "test:new", None, "revert").unwrap();
        assert!(!fresh.exists());
        mutate(root.clone(), path.clone(), "test:keep".into(), |_| {
            Ok(Some("kept\n".into()))
        })
        .unwrap();
        review(&root, "test:keep", None, "keep").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "kept\n");
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn ranges_trim_unchanged_lines_and_preserve_newlines() {
        let (start, removed, added, before, after, _) = describe(
            &Some("one\r\ntwo\r\nthree\r\n".into()),
            &Some("one\r\nnew\r\nthree\r\n".into()),
        );
        assert_eq!((start, removed, added), (2, 1, 1));
        assert_eq!((before.as_str(), after.as_str()), ("two\r\n", "new\r\n"));
    }
}
