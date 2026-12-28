//! Project discovery: identify languages, frameworks, package managers,
//! dependencies, manifests, and likely entry points from the file tree.
//!
//! Deliberately efficient: a single bounded directory scan (depth 3, a few
//! hundred entries) that looks for manifests and well-known files. It never
//! recursively reads every file — identification is by file NAME and, for a
//! handful of manifests, one bounded parse of the file's head.

use std::path::Path;

use serde::Serialize;

use crate::scope::{is_excluded_dir, is_forbidden_file};
use crate::tree::{ignored_by, load_ignore, IgnoreRule};

/// One detected project type (language + framework + tooling).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ProjectKind {
    /// Primary language (e.g. "rust", "typescript", "python").
    pub language: String,
    /// Framework, when detected (e.g. "react", "vite", "axum").
    pub frameworks: Vec<String>,
    /// Package manager / build tool (e.g. "cargo", "npm", "pip", "go").
    pub package_manager: Option<String>,
}

/// A dependency found in a manifest (bounded count).
#[derive(Debug, Clone, Serialize)]
pub struct Dependency {
    pub name: String,
    /// The section it came from, e.g. "dependencies" / "dev-dependencies".
    pub section: String,
}

/// The full project overview returned by `get_project_info`.
#[derive(Debug, Clone, Serialize)]
pub struct ProjectInfo {
    pub name: String,
    /// Detected kinds (usually one, occasionally two e.g. JS+Rust hybrid).
    pub kinds: Vec<ProjectKind>,
    /// A sample of the visible top-level layout, even for non-code folders.
    pub root_dirs: Vec<String>,
    pub root_files: Vec<String>,
    /// Manifest files found (e.g. "Cargo.toml", "package.json").
    pub manifests: Vec<String>,
    /// Likely entry points, relative paths (e.g. "src/main.rs").
    pub entry_points: Vec<String>,
    /// Source directories found at the top two levels (e.g. "src", "backend/src").
    pub source_dirs: Vec<String>,
    /// Bounded dependency list from the primary manifest.
    pub dependencies: Vec<Dependency>,
    /// Rough file counts gathered during the scan (bounded).
    pub file_count: usize,
}

/// One bounded directory scan collecting candidate names + source dirs.
#[derive(Default)]
struct Scan {
    visited: usize,
    root_dirs: Vec<String>,
    file_names: Vec<String>,
    /// Relative paths of directories that look like source roots.
    source_dirs: Vec<String>,
    file_count: usize,
}

const MAX_SCAN_ENTRIES: usize = 600;
const MAX_SCAN_DEPTH: usize = 3;

fn scan(root: &Path) -> Scan {
    let mut out = Scan::default();
    scan_dir(root, String::new(), 1, &mut out, &mut Vec::new());
    out.root_dirs.sort();
    out.root_dirs.truncate(16);
    out.source_dirs.sort();
    out.file_names.sort();
    out
}

fn scan_dir(abs: &Path, rel: String, depth: usize, out: &mut Scan, rules: &mut Vec<IgnoreRule>) {
    if depth > MAX_SCAN_DEPTH || out.visited >= MAX_SCAN_ENTRIES {
        return;
    }
    let Ok(read) = std::fs::read_dir(abs) else {
        return;
    };
    let inherited = rules.len();
    rules.extend(load_ignore(abs));
    let mut dirs: Vec<(String, std::path::PathBuf)> = Vec::new();
    for entry in read.flatten() {
        if out.visited >= MAX_SCAN_ENTRIES {
            break;
        }
        out.visited += 1;
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || is_forbidden_file(&name) || ft.is_symlink() {
            continue;
        }
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ignored_by(rules, &name, &child_rel, ft.is_dir()) {
            continue;
        }
        if ft.is_dir() {
            // Same exclusions as the explorer: never traverse build/VCS dirs.
            if is_excluded_dir(&name) {
                continue;
            }
            if depth == 1 {
                out.root_dirs.push(name.clone());
            }
            // A directory named src/lib/app/pkg (top two levels) is a source root.
            if depth <= 2 && matches!(name.as_str(), "src" | "lib" | "app" | "source" | "sources") {
                out.source_dirs.push(child_rel.clone());
            }
            dirs.push((child_rel, entry.path()));
        } else if ft.is_file() {
            out.file_count += 1;
            out.file_names.push(child_rel);
        }
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    for (child_rel, path) in dirs {
        if out.visited >= MAX_SCAN_ENTRIES {
            break;
        }
        scan_dir(&path, child_rel, depth + 1, out, rules);
    }
    rules.truncate(inherited);
}

fn has_file(scan: &Scan, name: &str) -> bool {
    // Manifest names are checked at any depth ≤ 3 by basename.
    scan.file_names
        .iter()
        .any(|f| f.rsplit('/').next() == Some(name))
}

fn has_any(scan: &Scan, names: &[&str]) -> bool {
    names.iter().any(|n| has_file(scan, n))
}

/// Detect kinds from the scanned tree. Order matters: more specific stacks
/// first (Rust+axum, Node+React/Vite), generic fallbacks last.
fn detect(scan: &Scan) -> Vec<ProjectKind> {
    let mut kinds: Vec<ProjectKind> = Vec::new();

    // ---- Rust / Cargo ----
    if has_file(scan, "Cargo.toml") {
        let mut frameworks = Vec::new();
        // Framework hints come from the Cargo.toml head parse done by the caller.
        if scan.file_names.iter().any(|f| f.contains("axum")) {
            frameworks.push("axum".into());
        }
        kinds.push(ProjectKind {
            language: "rust".into(),
            frameworks,
            package_manager: Some("cargo".into()),
        });
    }

    // ---- Node.js family ----
    if has_file(scan, "package.json") {
        let mut frameworks = Vec::new();
        let package_manager = if has_file(scan, "pnpm-lock.yaml") {
            Some("pnpm".to_string())
        } else if has_file(scan, "yarn.lock") {
            Some("yarn".to_string())
        } else if has_file(scan, "bun.lockb") || has_file(scan, "bun.lock") {
            Some("bun".to_string())
        } else if has_file(scan, "package-lock.json") {
            Some("npm".to_string())
        } else {
            Some("npm".to_string())
        };
        if has_file(scan, "vite.config.ts") || has_file(scan, "vite.config.js") {
            frameworks.push("vite".into());
        }
        if has_file(scan, "next.config.js")
            || has_file(scan, "next.config.ts")
            || has_file(scan, "next.config.mjs")
        {
            frameworks.push("next".into());
        }
        if has_file(scan, "svelte.config.js") {
            frameworks.push("svelte".into());
        }
        kinds.push(ProjectKind {
            language: "javascript".into(),
            frameworks,
            package_manager,
        });
    }

    // ---- Python ----
    if has_any(
        scan,
        &[
            "pyproject.toml",
            "requirements.txt",
            "setup.py",
            "Pipfile",
            "poetry.lock",
        ],
    ) || scan.file_names.iter().any(|f| f.ends_with(".py"))
    {
        let package_manager = if has_file(scan, "uv.lock") {
            Some("uv".to_string())
        } else if has_file(scan, "poetry.lock") {
            Some("poetry".to_string())
        } else if has_file(scan, "Pipfile") {
            Some("pipenv".to_string())
        } else if has_file(scan, "requirements.txt") || has_file(scan, "setup.py") {
            Some("pip".to_string())
        } else {
            None
        };
        kinds.push(ProjectKind {
            language: "python".into(),
            frameworks: Vec::new(),
            package_manager,
        });
    }

    // ---- Go ----
    if has_file(scan, "go.mod") {
        kinds.push(ProjectKind {
            language: "go".into(),
            frameworks: Vec::new(),
            package_manager: Some("go".into()),
        });
    }

    // ---- Java / JVM ----
    if has_file(scan, "build.gradle") || has_file(scan, "build.gradle.kts") {
        kinds.push(ProjectKind {
            language: "java".into(),
            frameworks: Vec::new(),
            package_manager: Some("gradle".into()),
        });
    } else if has_file(scan, "pom.xml") {
        kinds.push(ProjectKind {
            language: "java".into(),
            frameworks: Vec::new(),
            package_manager: Some("maven".into()),
        });
    }

    // ---- C# / .NET ----
    if scan
        .file_names
        .iter()
        .any(|f| f.ends_with(".csproj") || f.ends_with(".sln"))
    {
        kinds.push(ProjectKind {
            language: "csharp".into(),
            frameworks: Vec::new(),
            package_manager: Some("dotnet".into()),
        });
    }

    // ---- C/C++ ----
    if has_file(scan, "CMakeLists.txt") || has_file(scan, "Makefile") {
        kinds.push(ProjectKind {
            language: "c".into(),
            frameworks: Vec::new(),
            package_manager: Some("cmake".into()),
        });
    }

    kinds
}

/// Manifest files to report, in a stable, useful order.
const MANIFEST_NAMES: &[&str] = &[
    "Cargo.toml",
    "package.json",
    "go.mod",
    "pyproject.toml",
    "requirements.txt",
    "setup.py",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "CMakeLists.txt",
];

// Match basenames, but always report the exact path we observed. A nested
// manifest or index file does not imply there is one at the project root.
fn matching_paths(scan: &Scan, matches: impl Fn(&str) -> bool) -> Vec<String> {
    let mut paths: Vec<_> = scan
        .file_names
        .iter()
        .filter(|path| matches(path.rsplit('/').next().unwrap_or_default()))
        .cloned()
        .collect();
    paths.sort_by_key(|path| path.matches('/').count());
    paths.truncate(12);
    paths
}

fn manifests(scan: &Scan) -> Vec<String> {
    matching_paths(scan, |name| {
        MANIFEST_NAMES.contains(&name) || name.ends_with(".csproj") || name.ends_with(".sln")
    })
}

fn entry_points(scan: &Scan) -> Vec<String> {
    const ENTRIES: &[&str] = &[
        "main.rs",
        "lib.rs",
        "main.tsx",
        "main.ts",
        "main.jsx",
        "main.js",
        "index.tsx",
        "index.ts",
        "index.jsx",
        "index.js",
        "index.html",
        "app.js",
        "server.js",
        "main.py",
        "app.py",
        "manage.py",
        "main.go",
        "Main.java",
        "Program.cs",
        "main.c",
        "main.cpp",
    ];
    matching_paths(scan, |name| ENTRIES.contains(&name))
}

/// Parse a bounded dependency list from a manifest head. Only well-known
/// sections, only the first `max` entries — this is an overview, not an audit.
fn parse_dependencies(root: &Path, scan: &Scan, max: usize) -> Vec<Dependency> {
    let mut out = Vec::new();
    // Cargo.toml: [dependencies] / [dev-dependencies] / [workspace.dependencies]
    if has_file(scan, "Cargo.toml") {
        if let Ok(content) = std::fs::read_to_string(root.join("Cargo.toml")) {
            let mut section = String::new();
            for line in content.lines().take(400) {
                let line = line.trim();
                if line.starts_with('[') && line.ends_with(']') {
                    section = line[1..line.len() - 1].to_string();
                    continue;
                }
                if matches!(
                    section.as_str(),
                    "dependencies" | "dev-dependencies" | "workspace.dependencies"
                ) && !line.is_empty()
                    && !line.starts_with('#')
                {
                    if let Some(name) = line.split('=').next() {
                        let name = name.trim();
                        if !name.is_empty() && out.len() < max {
                            out.push(Dependency {
                                name: name.to_string(),
                                section: section.clone(),
                            });
                        }
                    }
                }
            }
        }
        return out;
    }
    // package.json: dependencies / devDependencies (JSON object keys).
    if has_file(scan, "package.json") {
        if let Ok(content) = std::fs::read_to_string(root.join("package.json")) {
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
                for key in ["dependencies", "devDependencies"] {
                    if let Some(obj) = v.get(key).and_then(|d| d.as_object()) {
                        for name in obj.keys().take(max.saturating_sub(out.len())) {
                            out.push(Dependency {
                                name: name.clone(),
                                section: key.to_string(),
                            });
                        }
                    }
                }
            }
        }
        return out;
    }
    // requirements.txt: one requirement per line.
    if has_file(scan, "requirements.txt") {
        if let Ok(content) = std::fs::read_to_string(root.join("requirements.txt")) {
            for line in content.lines().take(200) {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') || line.starts_with('-') {
                    continue;
                }
                let name: String = line
                    .split(|c: char| c == '=' || c == '>' || c == '<' || c == '!' || c == '[')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !name.is_empty() && out.len() < max {
                    out.push(Dependency {
                        name,
                        section: "requirements".into(),
                    });
                }
            }
        }
        return out;
    }
    // go.mod: module + require block names.
    if has_file(scan, "go.mod") {
        if let Ok(content) = std::fs::read_to_string(root.join("go.mod")) {
            let mut in_require = false;
            for line in content.lines().take(200) {
                let line = line.trim();
                if line.starts_with("require (") {
                    in_require = true;
                    continue;
                }
                if in_require && line == ")" {
                    in_require = false;
                    continue;
                }
                let candidate = if in_require {
                    Some(line)
                } else if line.starts_with("require ") {
                    Some(line.trim_start_matches("require ").trim())
                } else {
                    None
                };
                if let Some(c) = candidate {
                    if let Some(name) = c.split_whitespace().next() {
                        if !name.is_empty() && out.len() < max {
                            out.push(Dependency {
                                name: name.to_string(),
                                section: "require".into(),
                            });
                        }
                    }
                }
            }
        }
    }
    out
}

/// Build the full `ProjectInfo` for a canonical project root.
pub fn project_info(root: &Path, name: &str) -> ProjectInfo {
    build_info(root, name, true)
}

/// Automatic turn context needs only the layout, filtered by ignore rules.
/// No manifest bodies, dependency lists or source code enter the snapshot.
pub fn project_overview(root: &Path, name: &str) -> ProjectInfo {
    build_info(root, name, false)
}

fn build_info(root: &Path, name: &str, include_dependencies: bool) -> ProjectInfo {
    let s = scan(root);
    let kinds = detect(&s);
    let deps = if include_dependencies {
        parse_dependencies(root, &s, 20)
    } else {
        Vec::new()
    };
    ProjectInfo {
        name: name.to_string(),
        manifests: manifests(&s),
        entry_points: entry_points(&s),
        root_files: s
            .file_names
            .iter()
            .filter(|path| !path.contains('/'))
            .take(16)
            .cloned()
            .collect(),
        root_dirs: s.root_dirs,
        source_dirs: s.source_dirs,
        kinds,
        dependencies: deps,
        file_count: s.file_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ws-discovery-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn turn_overview_preserves_nested_paths_and_skips_file_contents() {
        let dir = tmp("nested");
        for folder in ["web/src", "api/src", "target", ".hidden", "node_modules"] {
            std::fs::create_dir_all(dir.join(folder)).unwrap();
        }
        for file in [
            "README.md",
            "credentials.json",
            "private.key",
            ".hidden/main.py",
            "target/main.c",
            "web/package.json",
            "web/src/main.tsx",
            "api/Cargo.toml",
            "api/src/main.rs",
        ] {
            std::fs::write(dir.join(file), "").unwrap();
        }
        std::fs::write(
            dir.join("package.json"),
            r#"{"dependencies":{"example":"1"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join(".gitignore"), "private/\n*.local\n").unwrap();
        std::fs::create_dir_all(dir.join("private")).unwrap();
        std::fs::write(dir.join("private/main.py"), "").unwrap();
        std::fs::write(dir.join("web/notes.local"), "").unwrap();
        std::fs::write(dir.join("web/.gitignore"), "server.js\n").unwrap();
        std::fs::write(dir.join("web/server.js"), "").unwrap();
        let info = project_overview(&dir, "nested");
        assert_eq!(info.root_dirs, ["api", "web"]);
        assert_eq!(info.root_files, ["README.md", "package.json"]);
        assert_eq!(info.source_dirs, ["api/src", "web/src"]);
        assert_eq!(
            info.manifests,
            ["package.json", "api/Cargo.toml", "web/package.json"]
        );
        assert_eq!(info.entry_points, ["api/src/main.rs", "web/src/main.tsx"]);
        assert_eq!(info.file_count, 6);
        assert!(info.dependencies.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_rust_cargo() {
        let dir = tmp("rust");
        std::fs::write(
            dir.join("Cargo.toml"),
            "[package]\nname = \"x\"\n\n[dependencies]\nserde = \"1\"\naxum = \"0.7\"\n",
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.rs"), "fn main() {}").unwrap();
        let info = project_info(&dir, "x");
        let kind = info.kinds.first().unwrap();
        assert_eq!(kind.language, "rust");
        assert_eq!(kind.package_manager.as_deref(), Some("cargo"));
        assert!(info.manifests.contains(&"Cargo.toml".to_string()));
        assert!(info.entry_points.iter().any(|e| e == "src/main.rs"));
        assert!(info.source_dirs.iter().any(|d| d == "src"));
        assert!(info
            .dependencies
            .iter()
            .any(|d| d.name == "serde" && d.section == "dependencies"));
        assert!(info.dependencies.iter().any(|d| d.name == "axum"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_node_react_vite() {
        let dir = tmp("node");
        std::fs::write(
            dir.join("package.json"),
            r#"{"name":"web","dependencies":{"react":"^19","react-dom":"^19"},"devDependencies":{"vite":"^6"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("vite.config.ts"), "export default {}").unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.tsx"), "x").unwrap();
        let info = project_info(&dir, "web");
        let kind = info.kinds.first().unwrap();
        assert_eq!(kind.language, "javascript");
        assert_eq!(kind.package_manager.as_deref(), Some("npm"));
        assert!(kind.frameworks.iter().any(|f| f == "vite"));
        assert!(info
            .dependencies
            .iter()
            .any(|d| d.name == "react" && d.section == "dependencies"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detects_python_java_go_csharp() {
        // Python
        let dir = tmp("py");
        std::fs::write(dir.join("requirements.txt"), "flask>=3\nrequests\n").unwrap();
        std::fs::write(dir.join("app.py"), "print(1)").unwrap();
        let info = project_info(&dir, "py");
        assert_eq!(info.kinds[0].language, "python");
        assert_eq!(info.kinds[0].package_manager.as_deref(), Some("pip"));
        assert!(info.dependencies.iter().any(|d| d.name == "flask"));
        let _ = std::fs::remove_dir_all(&dir);

        // Gradle
        let dir = tmp("java");
        std::fs::write(dir.join("build.gradle"), "plugins { id 'java' }").unwrap();
        let info = project_info(&dir, "j");
        assert_eq!(info.kinds[0].language, "java");
        assert_eq!(info.kinds[0].package_manager.as_deref(), Some("gradle"));
        let _ = std::fs::remove_dir_all(&dir);

        // Maven
        let dir = tmp("maven");
        std::fs::write(dir.join("pom.xml"), "<project/>").unwrap();
        let info = project_info(&dir, "m");
        assert_eq!(info.kinds[0].package_manager.as_deref(), Some("maven"));
        let _ = std::fs::remove_dir_all(&dir);

        // Go
        let dir = tmp("go");
        std::fs::write(
            dir.join("go.mod"),
            "module x\n\nrequire (\n\tyaml.v3 v3.0.1\n)",
        )
        .unwrap();
        let info = project_info(&dir, "g");
        assert_eq!(info.kinds[0].language, "go");
        assert!(info.dependencies.iter().any(|d| d.name.contains("yaml")));
        let _ = std::fs::remove_dir_all(&dir);

        // C# / .NET
        let dir = tmp("cs");
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/App.csproj"), "<Project/>").unwrap();
        let info = project_info(&dir, "c");
        assert_eq!(info.kinds[0].language, "csharp");
        assert_eq!(info.kinds[0].package_manager.as_deref(), Some("dotnet"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn never_lists_forbidden_files_in_names() {
        let dir = tmp("secrets");
        std::fs::write(dir.join("Cargo.toml"), "[package]\nname=\"s\"").unwrap();
        std::fs::write(dir.join(".env"), "KEY=1").unwrap();
        std::fs::write(dir.join("private.key"), "x").unwrap();
        let info = project_info(&dir, "s");
        // Manifests/names never include the secret files.
        assert!(!info.manifests.iter().any(|m| m.contains(".env")));
        assert!(!info.entry_points.iter().any(|e| e.contains(".env")));
        assert_eq!(info.file_count, 1, "only Cargo.toml counts as a file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_directory_yields_no_kinds() {
        let dir = tmp("empty");
        let info = project_info(&dir, "empty");
        assert!(info.kinds.is_empty());
        assert!(info.manifests.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
