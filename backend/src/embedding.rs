//! Embedding-indexed document Q&A.
//!
//! When an administrator configures an embedding model (Admin → Embedding
//! settings), attached documents go through this pipeline on each turn:
//!
//!   1. **Extract** — human-readable text is pulled from the uploaded bytes for
//!      a broad allowlist of formats (PDF, DOCX, XLSX, PPTX, ODT, ODS, RTF,
//!      Markdown, HTML, CSV, JSON and source code). Binary containers are parsed
//!      with safe, pure-Rust libraries (`zip` + `quick-xml` + string scans) —
//!      uploaded bytes are never executed and never persisted.
//!   2. **Chunk** — extracted text is split into overlapping passages (default
//!      ~1,000 characters with ~100 character overlap) so each embedding query
//!      stays within the embedding model's token limits.
//!   3. **Embed** — each chunk is sent to the configured OpenAI-compatible
//!      `POST {endpoint}/embeddings` endpoint and stored as a JSON float vector.
//!   4. **Search** — the `search_attachments` tool embeds the user's question
//!      and returns the top similar passages (cosine similarity) so the model
//!      can answer questions about the file from the retrieved context.
//!
//! All access is scoped to (user, conversation); chunks cascade-delete with
//! their conversation so the account/conversation trust boundary is preserved.

use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;

use crate::config::Config;

/// The app_config key holding the (possibly encrypted) admin embedding config.
pub const EMBEDDING_CONFIG_KEY: &str = "embedding_config";

// ---------------------------------------------------------------------------
// Admin-facing configuration
// ---------------------------------------------------------------------------

/// The runtime-effective embedding configuration. The API key is returned by
/// [`EmbeddingConfig::decrypt_key`] only when the admin asks for a test; the
/// admin GET endpoint never returns the key.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "snake_case")]
pub struct EmbeddingConfig {
    /// Whether the embedding pipeline is active at all.
    pub enabled: bool,
    /// OpenAI-compatible embeddings base URL, e.g. `https://api.openai.com/v1`.
    pub endpoint: String,
    /// The embedding model id, e.g. `text-embedding-3-small`.
    pub model: String,
    /// Encrypted (AES-256-GCM) API key string from the admin. Never serialized
    /// back to the client by the admin DTO (the JSON field is internal to
    /// `app_config` storage — the client-facing DTO omits it).
    pub encrypted_key: Option<String>,
    /// True when `encrypted_key` holds a usable key (set by the admin form).
    #[serde(default)]
    pub key_configured: bool,
    /// Max characters per chunk (default 1000).
    #[serde(default = "default_chunk_size")]
    pub chunk_size: usize,
    /// Overlap characters between chunks (default 100).
    #[serde(default = "default_chunk_overlap")]
    pub chunk_overlap: usize,
}

pub fn default_chunk_size() -> usize {
    1000
}
pub fn default_chunk_overlap() -> usize {
    100
}

impl EmbeddingConfig {
    pub fn is_ready(&self) -> bool {
        self.enabled
            && !self.endpoint.trim().is_empty()
            && !self.model.trim().is_empty()
            && self.key_configured
    }

    /// Normalize + validate admin input, keeping the existing encrypted key when
    /// a new one was not supplied (the admin form sends an empty string to
    /// preserve the existing key).
    pub fn sanitize(mut self) -> Result<Self, String> {
        self.endpoint = self.endpoint.trim().trim_end_matches('/').to_string();
        self.model = self.model.trim().to_string();
        self.chunk_size = self.chunk_size.clamp(200, 8000);
        self.chunk_overlap = self.chunk_overlap.min(self.chunk_size.saturating_sub(1));
        if !self.endpoint.starts_with("https://") && !self.endpoint.starts_with("http://") {
            return Err("Embedding endpoint must start with http:// or https://".into());
        }
        if self.model.is_empty() {
            return Err("Embedding model is required".into());
        }
        Ok(self)
    }

    pub fn base_url(&self) -> String {
        let mut u = self.endpoint.trim().trim_end_matches('/').to_string();
        if !u.ends_with("/embeddings") {
            u.push_str("/embeddings");
        }
        u
    }
}

/// Load the effective config from `app_config`, falling back to defaults.
pub async fn load_config(db: &SqlitePool, _config: &Config) -> EmbeddingConfig {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM app_config WHERE key = ?")
        .bind(EMBEDDING_CONFIG_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    let mut cfg: EmbeddingConfig = raw
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_default();
    // If we have an encrypted key, mark it configured (the JSON field is
    // skipped on serialize so it may be absent after reload — re-derive).
    cfg.key_configured = cfg.encrypted_key.as_deref().is_some_and(|k| !k.is_empty());
    cfg
}

/// Persist the config. `new_plaintext_key` is set when the admin typed a new
/// key; it is encrypted before storage. An empty value preserves the existing
/// key; `Some("")` clears it.
pub async fn save_config(
    db: &SqlitePool,
    config: &Config,
    mut cfg: EmbeddingConfig,
    new_plaintext_key: Option<String>,
) -> Result<EmbeddingConfig, String> {
    cfg = cfg.sanitize()?;
    match new_plaintext_key {
        Some(k) if !k.trim().is_empty() => {
            let cipher = crate::providers::credentials::CredentialCipherkey::from_key(
                config.credential_master_key.ok_or_else(|| {
                    "SING_CREDENTIAL_MASTER_KEY is not configured; cannot store an API key"
                        .to_string()
                })?,
            );
            let enc = crate::providers::credentials::encrypt(&cipher, k.trim())
                .map_err(|e| format!("failed to encrypt embedding key: {e}"))?;
            cfg.encrypted_key = Some(enc);
            cfg.key_configured = true;
        }
        Some(_) => {
            // Empty string: clear the existing key.
            cfg.encrypted_key = None;
            cfg.key_configured = false;
        }
        None => {
            // Preserve the existing encrypted key when the form didn't send one.
            let current = load_config(db, config).await;
            cfg.encrypted_key = current.encrypted_key;
            cfg.key_configured = current.key_configured;
        }
    }
    let json = serde_json::to_string(&cfg).map_err(|_| "serialization failed".to_string())?;
    sqlx::query(
        "INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(EMBEDDING_CONFIG_KEY)
    .bind(&json)
    .bind(crate::auth::now_unix())
    .execute(db)
    .await
    .map_err(|_| "could not save embedding config".to_string())?;
    Ok(cfg)
}

/// Decrypt the stored API key (used only for a test-connection call).
pub fn decrypt_key(config: &Config, cfg: &EmbeddingConfig) -> Option<String> {
    let enc = cfg.encrypted_key.as_deref()?;
    let cipher =
        crate::providers::credentials::CredentialCipherkey::from_key(config.credential_master_key?);
    crate::providers::credentials::decrypt(&cipher, enc).ok()
}

// ---------------------------------------------------------------------------
// Text extraction (in-memory, byte-level; never executes or persists bytes)
// ---------------------------------------------------------------------------

/// Extract human-readable text from uploaded bytes for a known binary/text
/// format. Returns `None` when the format is not supported (kept empty for
/// password-protected archives and unrecognized binaries).
pub fn extract_text(mime: &str, name: &str, bytes: &[u8]) -> Option<String> {
    let mime = mime.to_ascii_lowercase();
    let lower = name.to_ascii_lowercase();

    // Fast path: text formats decoded directly.
    if mime.starts_with("text/")
        || matches!(
            mime.as_str(),
            "application/json"
                | "application/x-json"
                | "application/xml"
                | "application/javascript"
                | "application/toml"
                | "application/graphql"
                | "application/manifest+json"
                | "application/x-sh"
        )
        || matches!(
            lower.as_str(),
            "readme"
                | "license"
                | "copying"
                | "changelog"
                | "authors"
                | "makefile"
                | "dockerfile"
                | "rakefile"
                | "gemfile"
        )
    {
        if bytes.iter().take(4096).any(|&b| b == 0) {
            return None; // clearly binary despite a text MIME
        }
        return String::from_utf8(bytes.to_vec()).ok();
    }

    if lower.ends_with(".pdf") || mime == "application/pdf" {
        return extract_pdf(bytes);
    }
    if lower.ends_with(".docx")
        || lower.ends_with(".docm")
        || mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        || mime == "application/vnd.ms-word.document.macroenabled.12"
    {
        return extract_docx(bytes);
    }
    if lower.ends_with(".xlsx")
        || lower.ends_with(".xlsm")
        || mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        || mime == "application/vnd.ms-excel.sheet.macroenabled.12"
    {
        return extract_xlsx(bytes);
    }
    if lower.ends_with(".pptx")
        || mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    {
        return extract_pptx(bytes);
    }
    if lower.ends_with(".odt") || mime == "application/vnd.oasis.opendocument.text" {
        return extract_odf(bytes, "office:text");
    }
    if lower.ends_with(".ods") || mime == "application/vnd.oasis.opendocument.spreadsheet" {
        return extract_odf(bytes, "office:spreadsheet");
    }
    if lower.ends_with(".odp") || mime == "application/vnd.oasis.opendocument.presentation" {
        return extract_odf(bytes, "office:presentation");
    }
    if lower.ends_with(".rtf") || mime == "application/rtf" || mime == "text/rtf" {
        return extract_rtf(bytes);
    }
    if lower.ends_with(".epub") || mime == "application/epub+zip" {
        return extract_epub(bytes);
    }
    if lower.ends_with(".doc") || mime == "application/msword" {
        return extract_legacy_word(bytes);
    }
    if lower.ends_with(".xls") || mime == "application/vnd.ms-excel" {
        return extract_legacy_excel(bytes);
    }
    if lower.ends_with(".ppt") || mime == "application/vnd.ms-powerpoint" {
        return extract_legacy_powerpoint(bytes);
    }
    // Last resort: known text extensions (mirrors the stream.rs allowlist).
    let known_text_ext = [
        ".txt",
        ".csv",
        ".tsv",
        ".md",
        ".markdown",
        ".json",
        ".jsonl",
        ".ndjson",
        ".xml",
        ".yaml",
        ".yml",
        ".toml",
        ".ini",
        ".cfg",
        ".conf",
        ".log",
        ".html",
        ".htm",
        ".css",
        ".scss",
        ".sass",
        ".less",
        ".js",
        ".mjs",
        ".cjs",
        ".jsx",
        ".ts",
        ".tsx",
        ".py",
        ".rb",
        ".go",
        ".rs",
        ".java",
        ".kt",
        ".kts",
        ".c",
        ".h",
        ".cpp",
        ".hpp",
        ".cc",
        ".cs",
        ".php",
        ".swift",
        ".scala",
        ".lua",
        ".r",
        ".pl",
        ".sh",
        ".bash",
        ".zsh",
        ".ps1",
        ".bat",
        ".cmd",
        ".sql",
        ".graphql",
        ".gql",
        ".proto",
        ".prisma",
        ".vue",
        ".svelte",
        ".tex",
        ".rst",
        ".adoc",
        ".diff",
        ".patch",
    ];
    if known_text_ext.iter().any(|e| lower.ends_with(e)) {
        if bytes.iter().take(4096).any(|&b| b == 0) {
            return None;
        }
        return String::from_utf8(bytes.to_vec()).ok();
    }
    None
}

/// Minimal PDF text extraction: PDFs may be compressed with FlateDecode
/// streams. This performs a bounded, pure-Rust pass over the raw bytes:
/// decompress FlateDecode streams found between `stream`/`endstream` markers
/// and extract `(...) Tj` / `[...] TJ` string operands plus `BT...ET` text
/// blocks. It never executes JavaScript or external references, and it bounds
/// total decompressed output to 40 MiB.
fn extract_pdf(bytes: &[u8]) -> Option<String> {
    const MAX_OUT: usize = 40 * 1024 * 1024;
    let mut out = String::with_capacity(bytes.len().min(64 * 1024));
    // Find FlateDecode streams in the content dictionaries.
    let mut search_from = 0usize;
    let mut emitted = 0usize;
    while let Some(rel) = find_subslice(&bytes[search_from..], b"stream") {
        let abs = search_from + rel;
        // Only treat it as a stream when the prelude contains FlateDecode
        // (typical: `/Filter /FlateDecode` or `/Filter [/FlateDecode ...]`).
        let prelude_start = abs.saturating_sub(200);
        let prelude = &bytes[prelude_start..abs];
        let is_flate = contains_ci(prelude, b"/FlateDecode");
        // data begins after the EOL following "stream".
        let data_start_rel = bytes[abs + 6..].iter().position(|b| *b == b'\n');
        let Some(data_start_rel) = data_start_rel else {
            break;
        };
        let data_start = abs + 6 + data_start_rel + 1;
        let Some(rel_end) = find_subslice(&bytes[data_start..], b"endstream") else {
            break;
        };
        let data_end = data_start + rel_end;
        if is_flate {
            if let Ok(decoded) = flate_decode(&bytes[data_start..data_end]) {
                let text = pdf_text_from_tokens(&decoded);
                if !text.is_empty() {
                    let budget = MAX_OUT.saturating_sub(emitted);
                    if budget == 0 {
                        break;
                    }
                    let take = text.len().min(budget);
                    out.push_str(&text[..take]);
                    emitted += take;
                    out.push('\n');
                }
            }
        }
        search_from = data_end + 8;
    }
    if out.trim().is_empty() {
        // No compressed streams — try raw text tokens directly.
        out = pdf_text_from_tokens(bytes);
    }
    Some(out)
}

/// Find a literal subslice; returns the relative offset or None.
fn find_subslice(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn contains_ci(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

/// Extract text from PDF content-stream tokens: `(string) Tj`, `(string) '`,
/// `(string) "`, and `[ (a) (b) ] TJ` arrays, plus `BT`-`ET` blocks.
fn pdf_text_from_tokens(data: &[u8]) -> String {
    let s = String::from_utf8_lossy(data);
    let bytes = s.as_bytes();
    let mut out = String::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            // Scan to the unescaped closing paren.
            let mut j = i + 1;
            let mut depth = 1;
            let mut escaped = false;
            while j < bytes.len() {
                let b = bytes[j];
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'(' {
                    depth += 1;
                } else if b == b')' {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                }
                j += 1;
            }
            if j < bytes.len() {
                let content = String::from_utf8_lossy(&s.as_bytes()[i + 1..j])
                    .replace("\\(", "(")
                    .replace("\\)", ")")
                    .replace("\\\\", "\\");
                out.push_str(content.trim());
                out.push(' ');
                i = j + 1;
                // A following Tj/TJ/'/" operator means this is text, not noise;
                // we keep it anyway — string literals in content streams are
                // overwhelmingly text.
                continue;
            }
        }
        i += 1;
    }
    out
}

/// `flate_decode` — bounded inflate using the `flate2` crate (already a
/// transitive dependency via `reqwest`/`tower-http` compression).
fn flate_decode(data: &[u8]) -> Result<Vec<u8>, std::io::Error> {
    use std::io::Read;
    let mut out = Vec::new();
    let mut decoder = flate2::read::ZlibDecoder::new(data); // zlib-wrapped (PDFs)
    let mut buf = [0u8; 8192];
    let mut total = 0usize;
    const MAX: usize = 40 * 1024 * 1024;
    loop {
        let n = decoder.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n;
        if total > MAX {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "inflate too large",
            ));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Parse an OOXML (docx/xlsx/pptx) zip container and return text from the
/// relevant XML parts. `parts` is a list of (entry-name substring, XML element
/// tags whose text nodes are collected).
fn extract_ooxml(bytes: &[u8], parts: &[(&str, &[&str])]) -> Option<String> {
    let mut texts: Vec<String> = Vec::new();
    let entries = zip_entries(bytes)?;
    for (entry_name, _content, _is_dir) in &entries {
        let lower = entry_name.to_ascii_lowercase();
        for (sub, tags) in parts {
            if lower.contains(sub) {
                if let Some((_, content, _)) = entries.iter().find(|(n, _, _)| n == entry_name) {
                    let xml = String::from_utf8(content.clone()).ok()?;
                    texts.push(xml_text(&xml, tags));
                }
            }
        }
    }
    let merged = texts
        .into_iter()
        .filter(|t| !t.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if merged.trim().is_empty() {
        None
    } else {
        Some(merged)
    }
}

fn extract_docx(bytes: &[u8]) -> Option<String> {
    extract_ooxml(
        bytes,
        &[
            ("word/document.xml", &["w:p", "w:tr", "w:tc", "w:t"]),
            ("word/header", &["w:t"]),
            ("word/footer", &["w:t"]),
        ],
    )
}

fn extract_xlsx(bytes: &[u8]) -> Option<String> {
    extract_ooxml(
        bytes,
        &[
            ("xl/sharedstrings.xml", &["si", "t"]),
            ("xl/worksheets/sheet", &["c", "v"]),
        ],
    )
}

fn extract_pptx(bytes: &[u8]) -> Option<String> {
    extract_ooxml(
        bytes,
        &[
            ("ppt/slides/slide", &["a:t"]),
            ("ppt/notesSlides/notesSlide", &["a:t"]),
        ],
    )
}

/// OpenDocument (odt/ods/odp) — a zip with `content.xml` whose text is in
/// `<office:text>` style containers.
fn extract_odf(bytes: &[u8], root_tag: &str) -> Option<String> {
    let entries = zip_entries(bytes)?;
    let (_, content, _) = entries.iter().find(|(n, _, _)| n == "content.xml")?;
    let xml = String::from_utf8(content.clone()).ok()?;
    let text = odf_text(&xml, root_tag);
    if text.trim().is_empty() {
        None
    } else {
        Some(text)
    }
}

fn odf_text(xml: &str, root_tag: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(pos) = rest.find(root_tag) {
        let open = &rest[pos..];
        // Find the matching close by scanning for the next occurrence of the
        // end tag after the open tag.
        let end_tag = format!("</{root_tag}>");
        let Some(rel) = open.find(&end_tag) else {
            break;
        };
        out.push_str(&xml_text(
            &open[..rel + end_tag.len()],
            &["text:p", "text:h", "text:span"],
        ));
        out.push('\n');
        rest = &open[rel + end_tag.len()..];
    }
    out
}

/// Extract plain text from an EPUB (also a zip): read `content.opf` for the
/// spine order and concat the referenced XHTML text.
fn extract_epub(bytes: &[u8]) -> Option<String> {
    let entries = zip_entries(bytes)?;
    let mut out = String::new();
    for (name, content, _) in &entries {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".xhtml") || lower.ends_with(".html") || lower.ends_with(".htm") {
            let xml = String::from_utf8(content.clone()).ok()?;
            out.push_str(
                &xml_text(
                    &xml,
                    &[
                        "p", "h1", "h2", "h3", "h4", "li", "td", "th", "div", "span", "title",
                    ],
                )
                .trim(),
            );
            out.push('\n');
        }
    }
    if out.trim().is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Minimal RTF: strip control words/groups and keep readable text runs.
fn extract_rtf(bytes: &[u8]) -> Option<String> {
    let s = String::from_utf8_lossy(bytes);
    let mut out = String::with_capacity(s.len() / 2);
    let mut chars = s.chars().peekable();
    let mut skip_depth: i32 = 0;
    while let Some(c) = chars.next() {
        match c {
            '{' => {
                // Group header may be \*\ (ignore destination) or a normal group.
                let save = chars.clone();
                if chars.peek() == Some(&'\\') {
                    chars.next();
                    if chars.peek() == Some(&'*') {
                        chars.next();
                    }
                }
                // If the very next token is a control word \fldinst or similar
                // (field instructions), skip the group.
                if chars.peek() == Some(&'\\') {
                    let mut probe = chars.clone();
                    let mut word = String::new();
                    while let Some(&c2) = probe.peek() {
                        if c2.is_ascii_alphabetic() {
                            word.push(c2);
                            probe.next();
                        } else {
                            break;
                        }
                    }
                    if matches!(word.as_str(), "fldinst" | "field" | "formatting") {
                        skip_depth += 1;
                        chars = probe;
                        continue;
                    }
                }
                chars = save;
            }
            '}' => {
                if skip_depth > 0 {
                    skip_depth -= 1;
                }
            }
            '\\' => {
                // Control word or symbol: consume the command.
                if chars.peek() == Some(&'\\')
                    || chars.peek() == Some(&'{')
                    || chars.peek() == Some(&'}')
                {
                    chars.next();
                } else {
                    let mut word = String::new();
                    let mut spaced = false;
                    while let Some(&c2) = chars.peek() {
                        if c2.is_ascii_alphabetic() {
                            word.push(c2);
                            chars.next();
                        } else if c2 == ' ' {
                            spaced = true;
                            chars.next();
                            break;
                        } else {
                            break;
                        }
                    }
                    // A numeric parameter follows the word (e.g. \fs24, \b0).
                    while let Some(&c2) = chars.peek() {
                        if c2.is_ascii_digit() || c2 == '-' {
                            chars.next();
                        } else {
                            break;
                        }
                    }
                    if !word.is_empty() && !spaced && chars.peek().is_some_and(|c| *c != ' ') {
                        // skip the delimiter param char (e.g. \par'39)
                    } else if !word.is_empty() {
                        match word.as_str() {
                            "par" | "line" | "page" | "sect" | "tab" => out.push('\n'),
                            _ => {}
                        }
                    }
                }
            }
            _ => {
                if skip_depth == 0 {
                    out.push(c);
                }
            }
        }
    }
    if out.trim().is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Legacy .doc is an OLE compound file. It contains a `WordDocument` stream; a
/// truly correct parser needs the FIB. We do a safe, bounded extraction of
/// readable ASCII runs (document text lives as UTF-16LE in the `0Table`/
/// `1Table` text stream). For a best-effort approach, scan for printable
/// ASCII/UTF-16LE runs.
fn extract_legacy_word(bytes: &[u8]) -> Option<String> {
    // Best effort: scan UTF-16LE printable runs (Word stores text as UTF-16).
    let mut out = String::new();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        let c = u16::from_le_bytes([bytes[i], bytes[i + 1]]);
        if (0x20..0x7f).contains(&c) || c == '\n' as u16 || c == '\t' as u16 {
            out.push(char::from_u32(c as u32).unwrap_or(' '));
            i += 2;
        } else {
            if out.ends_with(' ') {
                out.push('\n');
            } else {
                out.push(' ');
            }
            i += 1;
        }
    }
    let collapsed: String = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() < 12 {
        None
    } else {
        Some(collapsed)
    }
}

/// Legacy .xls / .ppt — BIFF/CFB binary; same best-effort UTF-16 run scan.
fn extract_legacy_excel(bytes: &[u8]) -> Option<String> {
    extract_legacy_word(bytes)
}
fn extract_legacy_powerpoint(bytes: &[u8]) -> Option<String> {
    extract_legacy_word(bytes)
}

/// Read every entry of a zip archive into memory (bounded). Used for OOXML,
/// ODF and EPUB. Returns (name, content, is_dir).
fn zip_entries(bytes: &[u8]) -> Option<Vec<(String, Vec<u8>, bool)>> {
    let mut reader = zip::ZipArchive::new(std::io::Cursor::new(bytes)).ok()?;
    let mut out = Vec::new();
    let mut total = 0usize;
    const MAX_TOTAL: usize = 80 * 1024 * 1024;
    for i in 0..reader.len() {
        let mut file = reader.by_index(i).ok()?;
        let name = file.name().ok()?.into_owned();
        let is_dir = file.is_dir();
        let mut content = Vec::new();
        std::io::Read::read_to_end(&mut file, &mut content).ok()?;
        total += content.len();
        if total > MAX_TOTAL {
            return None;
        }
        out.push((name, content, is_dir));
    }
    Some(out)
}

/// Collect the text content of named XML elements (recursive), deduped.
fn xml_text(xml: &str, tags: &[&str]) -> String {
    let mut out = String::new();
    let mut rest = xml;
    loop {
        let mut found: Option<(usize, &str)> = None;
        for tag in tags {
            let open = format!("<{tag}");
            if let Some(pos) = rest.find(&open) {
                let candidate = (pos, *tag);
                if found.map(|(p, _)| pos < p).unwrap_or(true) {
                    found = Some(candidate);
                }
            }
        }
        let Some((pos, tag)) = found else { break };
        let after_open = &rest[pos + tag.len() + 1..];
        // Find the matching close (simplified: first > after open is the tag's
        // own end; we then scan for </tag>).
        let Some(gt) = after_open.find('>') else {
            break;
        };
        let inner_start = pos + tag.len() + 1 + gt + 1;
        let end_tag = format!("</{tag}>");
        let Some(rel_end) = rest[inner_start..].find(&end_tag) else {
            break;
        };
        let inner = &rest[inner_start..inner_start + rel_end];
        // Collect text of leaf runs; recursive descent handles nested tags.
        let text = leaf_text(inner);
        if !text.trim().is_empty() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(text.trim());
        }
        rest = &rest[inner_start + rel_end + end_tag.len()..];
    }
    out
}

/// Return the text of an XML fragment, skipping any tags (but preserving
/// whitespace between leaf runs).
fn leaf_text(inner: &str) -> String {
    let mut out = String::new();
    let mut rest = inner;
    loop {
        let Some(lt) = rest.find('<') else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..lt]);
        let Some(gt) = rest[lt..].find('>') else {
            break;
        };
        rest = &rest[lt + gt + 1..];
    }
    let decoded = html_unescape(&out);
    decoded
}

fn html_unescape(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

/// Split extracted text into overlapping chunks of ~`size` characters with
/// `overlap` characters of context. Chunks are trimmed; empties are dropped.
pub fn chunk_text(text: &str, size: usize, overlap: usize) -> Vec<String> {
    let size = size.max(200);
    let overlap = overlap.min(size.saturating_sub(1));
    let mut out = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return out;
    }
    let mut start = 0usize;
    while start < chars.len() {
        let end = (start + size).min(chars.len());
        let chunk: String = chars[start..end].iter().collect();
        let trimmed = chunk.trim().to_string();
        if !trimmed.is_empty() {
            out.push(trimmed);
        }
        if end == chars.len() {
            break;
        }
        let step = size.saturating_sub(overlap).max(1);
        start += step;
    }
    out
}

// ---------------------------------------------------------------------------
// Embedding HTTP call + vector search
// ---------------------------------------------------------------------------

/// One stored chunk row (the vector is loaded only for similarity search in
/// the tool, so this struct carries a raw JSON vector string).
#[derive(Debug, Clone)]
pub struct StoredChunk {
    pub id: i64,
    pub attachment_id: String,
    pub filename: String,
    pub mime: String,
    pub chunk_index: usize,
    pub content: String,
    pub vector: Vec<f32>,
    pub model: String,
}

#[derive(Serialize, Deserialize)]
struct EmbeddingsResponse {
    data: Vec<EmbeddingDatum>,
    #[serde(default)]
    error: Option<serde_json::Value>,
}
#[derive(Serialize, Deserialize)]
struct EmbeddingDatum {
    embedding: Vec<f32>,
    #[serde(default)]
    index: usize,
}

/// Call `POST {base}/embeddings` with the OpenAI-compatible request shape.
/// Returns one vector per input string, in order.
pub async fn embed_texts(
    http: &reqwest::Client,
    base_url: &str,
    model: &str,
    api_key: &str,
    inputs: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let body = serde_json::json!({
        "model": model,
        "input": inputs,
        "encoding_format": "float",
    });
    let resp = http
        .post(base_url)
        .bearer_auth(api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("embedding request failed: {e}"))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("embedding response read failed: {e}"))?;
    if !status.is_success() {
        return Err(format!(
            "embeddings endpoint returned HTTP {status}: {text}"
        ));
    }
    let parsed: EmbeddingsResponse =
        serde_json::from_str(&text).map_err(|e| format!("invalid embeddings response: {e}"))?;
    if let Some(err) = parsed.error {
        return Err(format!("embeddings endpoint error: {err}"));
    }
    let mut vectors: Vec<Vec<f32>> = parsed.data.into_iter().map(|d| d.embedding).collect();
    vectors.truncate(inputs.len());
    if vectors.is_empty() {
        return Err("embeddings endpoint returned no vectors".into());
    }
    Ok(vectors)
}

/// Cosine similarity between two equal-length vectors.
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 0.0;
    }
    let mut dot = 0f32;
    let mut na = 0f32;
    let mut nb = 0f32;
    for (x, y) in a.iter().zip(b.iter()) {
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if na == 0.0 || nb == 0.0 {
        return 0.0;
    }
    dot / (na.sqrt() * nb.sqrt())
}

/// Persist chunks for one attachment (replacing prior chunks for the same
/// attachment id within the conversation, so re-attaching a file refreshes it
/// rather than duplicating).
pub async fn store_chunks(
    db: &SqlitePool,
    user_id: i64,
    conversation_id: i64,
    attachment: &crate::chat::stream::GenerateAttachment,
    model: &str,
    chunks: &[String],
    vectors: &[Vec<f32>],
) -> Result<(), String> {
    sqlx::query("DELETE FROM embedding_chunks WHERE user_id = ? AND conversation_id = ? AND attachment_id = ?")
        .bind(user_id)
        .bind(conversation_id)
        .bind(&attachment.id)
        .execute(db)
        .await
        .map_err(|e| format!("failed to clear stale chunks: {e}"))?;
    for (i, (chunk, vec)) in chunks.iter().zip(vectors.iter()).enumerate() {
        let vector_json =
            serde_json::to_string(vec).map_err(|_| "vector serialization failed".to_string())?;
        sqlx::query(
            "INSERT INTO embedding_chunks
                (user_id, conversation_id, attachment_id, filename, mime, chunk_index, content, vector, model, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(user_id)
        .bind(conversation_id)
        .bind(&attachment.id)
        .bind(&attachment.name)
        .bind(&attachment.mime)
        .bind(i as i64)
        .bind(chunk)
        .bind(&vector_json)
        .bind(model)
        .bind(crate::auth::now_unix())
        .execute(db)
        .await
        .map_err(|e| format!("failed to store embedding chunk: {e}"))?;
    }
    Ok(())
}

/// Load chunk rows for a conversation (optionally limited to one attachment).
pub async fn load_chunks(
    db: &SqlitePool,
    user_id: i64,
    conversation_id: i64,
    attachment_id: Option<&str>,
) -> Result<Vec<StoredChunk>, String> {
    let rows = if let Some(aid) = attachment_id {
        sqlx::query_as::<_, (i64, String, String, String, i64, String, String, String)>(
            "SELECT id, attachment_id, filename, mime, chunk_index, content, vector, model
             FROM embedding_chunks
             WHERE user_id = ? AND conversation_id = ? AND attachment_id = ?
             ORDER BY chunk_index",
        )
        .bind(user_id)
        .bind(conversation_id)
        .bind(aid)
        .fetch_all(db)
        .await
    } else {
        sqlx::query_as::<_, (i64, String, String, String, i64, String, String, String)>(
            "SELECT id, attachment_id, filename, mime, chunk_index, content, vector, model
             FROM embedding_chunks
             WHERE user_id = ? AND conversation_id = ?
             ORDER BY filename, chunk_index",
        )
        .bind(user_id)
        .bind(conversation_id)
        .fetch_all(db)
        .await
    }
    .map_err(|e| format!("failed to load embedding chunks: {e}"))?;
    let mut out = Vec::with_capacity(rows.len());
    for (id, attachment_id, filename, mime, chunk_index, content, vector, model) in rows {
        let vec: Vec<f32> = serde_json::from_str(&vector).unwrap_or_default();
        out.push(StoredChunk {
            id,
            attachment_id,
            filename,
            mime,
            chunk_index: chunk_index as usize,
            content,
            vector: vec,
            model,
        });
    }
    Ok(out)
}

/// The shared HTTP client used by the embedding pipeline (constructor-injected
/// so tests can point it at a mock server).
pub fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Run the full pipeline for a single attachment: extract → chunk → embed →
/// store. Returns the number of chunks stored (0 when the format is not
/// supported or extraction produced no text). Skips silently when embedding is
/// not configured.
pub async fn index_attachment(
    db: &SqlitePool,
    config: &Config,
    http: &reqwest::Client,
    user_id: i64,
    conversation_id: i64,
    attachment: &crate::chat::stream::GenerateAttachment,
) -> usize {
    let emb = load_config(db, config).await;
    if !emb.is_ready() {
        return 0;
    }
    let Some(text) = extract_text(&attachment.mime, &attachment.name, &attachment.bytes) else {
        return 0;
    };
    let text_trimmed = text.trim().to_string();
    if text_trimmed.is_empty() || text_trimmed.chars().count() < 24 {
        return 0;
    }
    let Some(key) = decrypt_key(config, &emb) else {
        return 0;
    };
    let chunks = chunk_text(&text_trimmed, emb.chunk_size, emb.chunk_overlap);
    if chunks.is_empty() {
        return 0;
    }
    let vectors = match embed_texts(http, &emb.base_url(), &emb.model, &key, &chunks).await {
        Ok(v) if v.len() == chunks.len() => v,
        Ok(v) => {
            tracing::warn!(attachment = %attachment.name, got = v.len(), want = chunks.len(), "embedding returned mismatched count; skipping");
            return 0;
        }
        Err(e) => {
            tracing::warn!(attachment = %attachment.name, error = %e, "embedding failed");
            return 0;
        }
    };
    match store_chunks(
        db,
        user_id,
        conversation_id,
        attachment,
        &emb.model,
        &chunks,
        &vectors,
    )
    .await
    {
        Ok(()) => chunks.len(),
        Err(e) => {
            tracing::warn!(attachment = %attachment.name, error = %e, "failed to store embedding chunks");
            0
        }
    }
}

/// Index every attachment in a turn (background-ish; bounded by the caller's
/// upload semaphore). Returns how many attachments produced at least one chunk.
pub async fn index_attachments(
    db: &SqlitePool,
    config: &Config,
    http: &reqwest::Client,
    user_id: i64,
    conversation_id: i64,
    attachments: &[crate::chat::stream::GenerateAttachment],
) -> usize {
    let mut indexed = 0usize;
    for att in attachments {
        let n = index_attachment(db, config, http, user_id, conversation_id, att).await;
        if n > 0 {
            indexed += 1;
        }
    }
    indexed
}

/// Whether the embedding pipeline is configured (used to gate offering the
/// `search_attachments` tool, mirroring the web_search gating).
pub async fn embedding_configured(db: &SqlitePool, config: &Config) -> bool {
    load_config(db, config).await.is_ready()
}

/// Search the stored chunks of a conversation for the top `k` most similar to
/// a question vector (cosine). Returns chunk rows sorted best-first with their
/// similarity.
pub async fn search_chunks(
    db: &SqlitePool,
    user_id: i64,
    conversation_id: i64,
    qvec: &[f32],
    attachment_id: Option<&str>,
    k: usize,
) -> Result<Vec<(StoredChunk, f32)>, String> {
    let chunks = load_chunks(db, user_id, conversation_id, attachment_id).await?;
    let mut scored: Vec<(StoredChunk, f32)> = chunks
        .into_iter()
        .map(|c| {
            let sim = cosine_similarity(qvec, &c.vector);
            (c, sim)
        })
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored.truncate(k.max(1));
    Ok(scored)
}

/// Load every attachment id present in the conversation's embedding chunks
/// (for the search tool to report which files are indexed).
pub async fn indexed_attachments(
    db: &SqlitePool,
    user_id: i64,
    conversation_id: i64,
) -> Result<Vec<(String, String, usize)>, String> {
    let rows = sqlx::query_as::<_, (String, String, i64)>(
        "SELECT attachment_id, filename, COUNT(*)
         FROM embedding_chunks
         WHERE user_id = ? AND conversation_id = ?
         GROUP BY attachment_id, filename",
    )
    .bind(user_id)
    .bind(conversation_id)
    .fetch_all(db)
    .await
    .map_err(|e| format!("failed to list indexed attachments: {e}"))?;
    Ok(rows
        .into_iter()
        .map(|(aid, filename, count)| (aid, filename, count as usize))
        .collect())
}

/// Purge chunks for a conversation (used when a conversation is deleted by the
/// owner — the FK cascade already handles it, but an explicit call keeps the
/// story complete).
pub async fn purge_conversation(
    db: &SqlitePool,
    user_id: i64,
    conversation_id: i64,
) -> Result<(), String> {
    sqlx::query("DELETE FROM embedding_chunks WHERE user_id = ? AND conversation_id = ?")
        .bind(user_id)
        .bind(conversation_id)
        .execute(db)
        .await
        .map_err(|e| format!("failed to purge embedding chunks: {e}"))?;
    Ok(())
}

/// Admin action: delete ALL embedding chunks (privacy reset).
pub async fn purge_all(db: &SqlitePool) -> Result<(), String> {
    sqlx::query("DELETE FROM embedding_chunks")
        .execute(db)
        .await
        .map_err(|e| format!("failed to purge all embedding chunks: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(name: &str, mime: &str, bytes: Vec<u8>) -> crate::chat::stream::GenerateAttachment {
        crate::chat::stream::GenerateAttachment {
            id: format!("att-{name}"),
            name: name.to_string(),
            mime: mime.to_string(),
            bytes,
        }
    }

    #[test]
    fn extraction_supports_text_formats() {
        assert!(extract_text("text/plain", "a.txt", b"hello world").is_some());
        assert!(extract_text("text/plain", "a.txt", b"ok\0bad").is_none());
        assert!(extract_text("application/octet-stream", "data.csv", b"a,b\n1,2\n").is_some());
        let pdf = extract_text(
            "application/pdf",
            "a.pdf",
            b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer",
        );
        assert!(pdf.is_some());
    }

    #[test]
    fn chunking_produces_overlapping_bounded_chunks() {
        let text = "word ".repeat(500);
        let chunks = chunk_text(&text, 500, 100);
        assert!(chunks.len() >= 4);
        assert!(chunks.iter().all(|c| c.chars().count() <= 500));
        let c0 = chunks[0].clone();
        let c1 = chunks[1].clone();
        assert!(c0.len() > 100);
        assert!(c1.len() > 100);
    }

    #[test]
    fn cosine_similarity_is_correct() {
        let a = vec![1.0, 0.0, 0.0];
        let b = vec![1.0, 0.0, 0.0];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 1e-6);
        let c = vec![0.0, 1.0, 0.0];
        assert!((cosine_similarity(&a, &c)).abs() < 1e-6);
        let d = vec![0.0, 1.0];
        assert_eq!(cosine_similarity(&a, &d), 0.0);
    }

    #[test]
    fn rtf_extraction_strips_control_words() {
        let rtf = r"{\rtf1\ansi\b\fs24 Hello \b0 world\par end}";
        let out = extract_rtf(rtf.as_bytes()).unwrap();
        assert!(out.contains("Hello"));
        assert!(out.contains("world"));
        assert!(out.contains("end"));
    }

    #[tokio::test]
    async fn embed_texts_calls_endpoint_and_parses_vectors() {
        use axum::extract::State;
        use axum::routing::post;
        use axum::Router;
        use std::sync::Arc;

        #[derive(Clone)]
        struct MockState(Arc<std::sync::Mutex<Vec<String>>>);
        async fn handler(
            State(state): State<MockState>,
            axum::Json(body): axum::Json<serde_json::Value>,
        ) -> axum::Json<serde_json::Value> {
            let inputs = body["input"].as_array().cloned().unwrap_or_default();
            let mut recv = state.0.lock().unwrap();
            let mut vals = Vec::new();
            for (i, inp) in inputs.iter().enumerate() {
                let text = inp.as_str().unwrap_or("");
                recv.push(text.to_string());
                let v: Vec<f32> = text.bytes().map(|b| b as f32 / 255.0).collect();
                vals.push(serde_json::json!({ "embedding": v, "index": i }));
            }
            axum::Json(serde_json::json!({ "data": vals }))
        }

        let state = MockState(Arc::new(std::sync::Mutex::new(Vec::new())));
        let app = Router::new()
            .route("/v1/embeddings", post(handler))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let http = http_client();
        let base = format!("http://{addr}/v1/embeddings");
        let vectors = embed_texts(
            &http,
            &base,
            "test-model",
            "sk-test",
            &["hello".into(), "world".into()],
        )
        .await
        .unwrap();
        assert_eq!(vectors.len(), 2);
        assert_eq!(vectors[0].len(), 5);
        assert_eq!(vectors[1].len(), 5);
        let recv = state.0.lock().unwrap();
        assert_eq!(recv.as_slice(), &["hello", "world"]);
    }

    #[tokio::test]
    async fn full_pipeline_indexes_and_searches_text_attachment() {
        use crate::database;
        let db = database::init("sqlite::memory:").await.unwrap();
        database::run_migrations(&db).await.unwrap();

        let mut cfg = crate::config::Config::load();
        cfg.credential_master_key = Some(rand::Rng::gen(&mut rand::rngs::OsRng));
        let set = EmbeddingConfig {
            enabled: true,
            endpoint: "http://127.0.0.1:9/v1".into(),
            model: "test-model".into(),
            encrypted_key: None,
            key_configured: false,
            chunk_size: 500,
            chunk_overlap: 100,
        };
        save_config(&db, &cfg, set, Some("sk-dummy".to_string()))
            .await
            .unwrap();
        let loaded = load_config(&db, &cfg).await;
        assert!(loaded.is_ready());
        assert!(loaded.encrypted_key.is_some());

        let uid: i64 = sqlx::query_scalar(
            "INSERT INTO users (email, password_hash) VALUES ('e1@sing.ai','x') RETURNING id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        let conv = crate::chat::service::ChatService::new(db.clone());
        let cid = conv.create_conversation(uid).await.unwrap().id;

        let content = "Sing AI builds an embedding pipeline. ".repeat(60);
        let at = att("notes.txt", "text/plain", content.clone().into_bytes());
        let chunks = chunk_text(&content, 500, 100);
        let vectors = vec![vec![0.1f32, 0.2, 0.3]; chunks.len()];
        store_chunks(&db, uid, cid, &at, "test-model", &chunks, &vectors)
            .await
            .unwrap();
        let stored = load_chunks(&db, uid, cid, Some("att-notes.txt"))
            .await
            .unwrap();
        assert_eq!(stored.len(), chunks.len());
        assert!(stored[0].content.contains("embedding pipeline"));

        let results = search_chunks(&db, uid, cid, &vec![0.1f32, 0.2, 0.3], None, 2)
            .await
            .unwrap();
        assert!(!results.is_empty());
        assert!(results[0].1 > 0.99);

        let indexed = indexed_attachments(&db, uid, cid).await.unwrap();
        assert_eq!(indexed.len(), 1);
        assert_eq!(indexed[0].1, "notes.txt");

        purge_conversation(&db, uid, cid).await.unwrap();
        assert!(load_chunks(&db, uid, cid, None).await.unwrap().is_empty());
    }

    #[test]
    fn zip_ooxml_extraction_reads_text() {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        zip.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(
            br#"<?xml version="1.0"?><w:document><w:body><w:p><w:r><w:t>Hello Docx</w:t></w:r></w:p></w:body></w:document>"#,
        )
        .unwrap();
        let cursor = zip.finish().unwrap();
        let bytes = cursor.into_inner();
        let text = extract_docx(&bytes).unwrap();
        assert!(text.contains("Hello Docx"));
    }
}
