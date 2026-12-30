//! The workspace scope: the single security boundary for all filesystem access.
//!
//! Every path that reaches a Tauri command is resolved and canonicalized, then
//! verified to live INSIDE the currently selected workspace root. This is the
//! only place filesystem access is granted, so traversal (`..`), absolute
//! escapes, and symlink escapes all fail here rather than at the command layer.
//!
//! Rules:
//!   * The root itself is canonicalized once at selection time.
//!   * A relative path (from the frontend) is joined to the root, canonicalized,
//!     and must retain the root as a strict prefix.
//!   * Symlinks are resolved by the canonicalization; a link that points outside
//!     the root is refused. Directory traversal does NOT follow symlinks that
//!     escape the workspace.
//!   * `.env` files (and dotfiles carrying credentials) are never listed, never
//!     read, and never sent to the AI context.

use std::path::{Path, PathBuf};
use std::sync::RwLock;

/// Directories never shown or traversed (build output, dependency trees, VCS).
pub const EXCLUDED_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".git",
    ".svn",
    ".hg",
    ".next",
    ".nuxt",
    ".cache",
    ".gradle",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vs",
];

/// Files never exposed in the interface or the AI context: environment files,
/// credential stores, and key material. Matching is by exact file name or
/// prefix (`.env`, `.env.local`, `credentials.json`, `*.pem`, ...).
pub const EXCLUDED_FILES_EXACT: &[&str] = &[
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.production",
    ".env.production.local",
    ".env.test",
    ".env.test.local",
    "credentials.json",
    "secrets.json",
    ".npmrc",
    ".netrc",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
];

/// File-name suffixes that always carry key material.
pub const EXCLUDED_FILE_SUFFIXES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".keystore"];

/// The currently selected workspace root. `None` until a folder is opened.
static ROOT: RwLock<Option<PathBuf>> = RwLock::new(None);

/// Set the workspace root. The path is canonicalized once so every later check
/// compares canonical forms.
pub fn set_root(path: &Path) -> Result<PathBuf, String> {
    let canonical = path
        .canonicalize()
        .map_err(|e| format!("could not open folder: {e}"))?;
    if !canonical.is_dir() {
        return Err("the selected path is not a directory".into());
    }
    let mut guard = ROOT
        .write()
        .map_err(|_| "workspace state poisoned".to_string())?;
    *guard = Some(canonical.clone());
    Ok(canonical)
}

/// The canonical workspace root, or an error when no folder is open.
pub fn root() -> Result<PathBuf, String> {
    ROOT.read()
        .map_err(|_| "workspace state poisoned".to_string())?
        .clone()
        .ok_or_else(|| "no workspace folder is open".to_string())
}

/// True when the file is one we never expose (.env, keys, credential stores).
pub fn is_forbidden_file(file_name: &str) -> bool {
    let lower = file_name.to_lowercase();
    if EXCLUDED_FILES_EXACT.iter().any(|f| lower == *f) {
        return true;
    }
    // Any `.env.<anything>` variant (`.env.staging`, `.env.shared`, ...).
    if lower == ".env" || lower.starts_with(".env.") {
        return true;
    }
    if EXCLUDED_FILE_SUFFIXES.iter().any(|s| lower.ends_with(s)) {
        return true;
    }
    false
}

/// True when the directory is one we never traverse or display.
pub fn is_excluded_dir(dir_name: &str) -> bool {
    EXCLUDED_DIRS.iter().any(|d| dir_name == *d)
}

/// Resolve a frontend-relative path against the root and verify it stays inside
/// the workspace. This is THE gate for every command; it must never be skipped.
///
/// `rel` may be empty (the root itself), a single entry, or a nested relative
/// path with `/` or `\` separators. Absolute paths are accepted ONLY when they
/// are already inside the canonical root (the explorer sends absolute paths for
/// opened files); anything outside is refused.
pub fn resolve_inside(rel: &str) -> Result<PathBuf, String> {
    let root = root()?;
    let rel_trim = rel.trim();
    let candidate: PathBuf = if rel_trim.is_empty() {
        root.clone()
    } else {
        let p = Path::new(rel_trim);
        if p.is_absolute() {
            // Already-absolute path: canonicalize and check containment.
            p.to_path_buf()
        } else {
            // Refuse `..` components BEFORE joining so the check is explicit
            // (canonicalize would collapse them, but refusing early keeps the
            // intent clear and blocks traversal even if canonicalize changes).
            for comp in p.components() {
                if matches!(comp, std::path::Component::ParentDir) {
                    return Err("path traversal is not permitted".into());
                }
            }
            root.join(p)
        }
    };

    let canonical = candidate
        .canonicalize()
        .map_err(|_| "path does not exist inside the workspace".to_string())?;

    // Containment: the canonical path must be the root itself or a descendant.
    if canonical == root {
        return Ok(canonical);
    }
    if canonical.starts_with(&root) {
        // A direct child of the root is always fine. A deeper path is fine too:
        // canonicalize resolved every symlink along the way, so a symlink that
        // pointed outside would no longer start with the root.
        return Ok(canonical);
    }
    Err("path is outside the workspace".into())
}

/// Resolve a command's directory without injecting a shell-specific cd prefix.
pub fn command_directory(rel: &str) -> Result<PathBuf, String> {
    let dir = resolve_inside(rel)?;
    let base = root()?;
    let relative = dir
        .strip_prefix(&base)
        .map_err(|_| "working_dir is outside the project")?;
    if !dir.is_dir() {
        return Err("working_dir must be an existing project directory".into());
    }
    for part in relative.components() {
        let name = part.as_os_str().to_string_lossy();
        if is_forbidden_file(&name) || is_excluded_dir(&name) {
            return Err("working_dir is a protected directory".into());
        }
    }
    Ok(dir)
}

/// Resolve an existing OR new file against the current workspace root.
pub fn resolve_writable_path(rel: &str) -> Result<PathBuf, String> {
    let root = root()?;
    resolve_writable_in(&root, rel)
}

/// Resolve an existing OR new file inside `root` without weakening traversal or
/// symlink checks. For a new file, canonicalize its nearest existing ancestor
/// before appending the missing components. Refuse secret names and excluded directories.
pub fn resolve_writable_in(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.trim().is_empty() {
        return Err("missing file path".into());
    }
    let input = Path::new(rel);
    if input
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("path traversal is not permitted".into());
    }
    let candidate = if input.is_absolute() {
        input.to_path_buf()
    } else {
        root.join(input)
    };
    let mut ancestor = candidate.clone();
    let mut missing = Vec::new();
    while !ancestor.exists() {
        // Dangling symlinks must not be treated as new regular files.
        if std::fs::symlink_metadata(&ancestor).is_ok() {
            return Err("unresolved symlink".into());
        }
        missing.push(ancestor.file_name().ok_or("invalid path")?.to_os_string());
        if !ancestor.pop() {
            return Err("invalid file path".into());
        }
    }
    let mut resolved = ancestor.canonicalize().map_err(|e| e.to_string())?;
    if !resolved.starts_with(root) {
        return Err("path is outside the workspace".into());
    }
    for component in missing.into_iter().rev() {
        resolved.push(component);
    }
    let relative = resolved
        .strip_prefix(root)
        .map_err(|_| "path outside workspace")?;
    if relative.as_os_str().is_empty() {
        return Err("cannot edit the workspace root".into());
    }
    for component in relative.components() {
        let name = component.as_os_str().to_string_lossy();
        if is_forbidden_file(&name) || is_excluded_dir(&name) {
            return Err("path is not editable: protected file or directory".into());
        }
    }
    Ok(resolved)
}

/// Read a text file inside the workspace. Forbidden files (.env, keys) are
/// refused before any bytes are read.
pub fn read_file_scoped(rel: &str, max_bytes: u64) -> Result<String, String> {
    let path = resolve_inside(rel)?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    if is_forbidden_file(&name) {
        return Err(format!(
            "\"{name}\" is not viewable: it may contain credentials or environment secrets."
        ));
    }
    if !path.is_file() {
        return Err("not a file".into());
    }
    let meta = std::fs::metadata(&path).map_err(|e| format!("could not read file: {e}"))?;
    if meta.len() > max_bytes {
        return Err(format!(
            "file is too large to display (limit {} MB)",
            max_bytes / (1024 * 1024)
        ));
    }
    std::fs::read_to_string(&path)
        .map_err(|_| "file is not valid UTF-8 text (binary files are not displayed)".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmpdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ws-scope-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn forbidden_files_are_named_exactly() {
        assert!(is_forbidden_file(".env"));
        assert!(is_forbidden_file(".env.local"));
        assert!(is_forbidden_file(".env.production"));
        assert!(is_forbidden_file("server.pem"));
        assert!(is_forbidden_file("private.key"));
        assert!(!is_forbidden_file("environment.ts"));
        assert!(!is_forbidden_file("main.rs"));
    }

    #[test]
    fn excluded_dirs_match_names() {
        assert!(is_excluded_dir("node_modules"));
        assert!(is_excluded_dir(".git"));
        assert!(is_excluded_dir("target"));
        assert!(!is_excluded_dir("src"));
    }

    #[test]
    fn traversal_components_are_refused_before_join() {
        // resolve_inside refuses `..` before any filesystem access; without a
        // root set it fails at the root check first. The ordering matters:
        // set a root, then confirm `..` is rejected.
        let dir = tmpdir("traversal");
        let sub = dir.join("sub");
        fs::create_dir_all(&sub).unwrap();
        set_root(&dir).unwrap();

        let err = resolve_inside("sub/../../etc").unwrap_err();
        assert!(err.contains("traversal"), "{err}");

        // A benign relative path resolves inside.
        let ok = resolve_inside("sub").unwrap();
        assert!(ok.starts_with(&dir.canonicalize().unwrap()));
        assert_eq!(command_directory("sub").unwrap(), ok);
        assert_eq!(command_directory("").unwrap(), dir.canonicalize().unwrap());
        fs::write(sub.join("file"), b"test").unwrap();
        fs::create_dir(sub.join(".git")).unwrap();
        for bad in ["sub/..", "sub/file", "sub/.git", "missing"] {
            assert!(command_directory(bad).is_err());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn symlink_escape_is_refused() {
        #[cfg(unix)]
        {
            let dir = tmpdir("symlink");
            let outside = tmpdir("symlink-outside");
            fs::write(outside.join("secret.txt"), "outside").unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("link")).unwrap();
            set_root(&dir).unwrap();

            // The symlink resolves OUTSIDE the root → refused.
            assert!(resolve_inside("link/secret.txt").is_err());
            // A symlink inside the root to an inside target is fine.
            fs::create_dir(dir.join("real")).unwrap();
            fs::write(dir.join("real/a.txt"), "hi").unwrap();
            std::os::unix::fs::symlink(dir.join("real/a.txt"), dir.join("alias.txt")).unwrap();
            assert!(resolve_inside("alias.txt").is_ok());

            let _ = fs::remove_dir_all(&dir);
            let _ = fs::remove_dir_all(&outside);
        }
    }

    #[test]
    fn env_files_are_never_readable_even_inside_the_root() {
        let dir = tmpdir("envread");
        fs::write(dir.join(".env"), "API_KEY=super-secret").unwrap();
        fs::write(dir.join("app.txt"), "hello").unwrap();
        set_root(&dir).unwrap();

        let err = read_file_scoped(".env", 1024 * 1024).unwrap_err();
        assert!(err.contains("not viewable"), "{err}");
        let ok = read_file_scoped("app.txt", 1024 * 1024).unwrap();
        assert_eq!(ok, "hello");
        let _ = fs::remove_dir_all(&dir);
    }
}
