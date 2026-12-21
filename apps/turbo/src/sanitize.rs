//! Strict relative path sanitisation matching `apps/web/src/lib/engine/sanitize.ts`.

use std::path::{Path, PathBuf};

fn is_reserved_windows_name(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("");
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn strip_drive_prefix(raw: &str) -> &str {
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        &raw[2..]
    } else {
        raw
    }
}

/// Sanitises one path segment, returning `None` if it is empty or traverses parent directories.
#[must_use]
pub fn sanitize_segment(raw: &str) -> Option<String> {
    if raw.is_empty() || raw == "." || raw == ".." {
        return None;
    }
    let filtered: String = raw
        .chars()
        .filter(|&c| (c as u32) >= 32)
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '\\' | '/' | '|' | '?' | '*' => '_',
            _ => c,
        })
        .collect();
    let trimmed = filtered.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }
    let mut clean = if is_reserved_windows_name(trimmed) {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    };
    if clean.len() > 200 {
        let mut end = 200;
        while !clean.is_char_boundary(end) {
            end -= 1;
        }
        clean.truncate(end);
    }
    Some(clean)
}

/// Sanitises a single filename for standalone file saves.
#[must_use]
pub fn sanitize_file_name(raw: &str) -> String {
    let normalized = strip_drive_prefix(raw).replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').collect();
    if parts.last().copied() == Some("..") {
        return "received-file".to_string();
    }
    parts
        .into_iter()
        .filter_map(sanitize_segment)
        .next_back()
        .unwrap_or_else(|| "received-file".to_string())
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    let mut end = s.len().min(max_bytes);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn truncate_utf8_suffix(s: &str, max_bytes: usize) -> &str {
    let mut start = s.len().saturating_sub(max_bytes);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    &s[start..]
}

/// Sanitises an untrusted relative bundle/folder path into a safe destination under `root`.
#[must_use]
pub fn sanitize_relative_path(raw: &str, fallback_name: &str) -> String {
    let normalized = strip_drive_prefix(raw).replace('\\', "/");
    let segments: Vec<String> = normalized.split('/').filter_map(sanitize_segment).collect();

    if segments.is_empty() {
        return sanitize_file_name(fallback_name);
    }
    let joined = segments.join("/");
    if joined.len() <= 1024 {
        joined
    } else {
        let fb = sanitize_file_name(fallback_name);
        let prefix = truncate_utf8_prefix(&joined, 1000);
        let suffix = truncate_utf8_suffix(&fb, 23);
        format!("{prefix}_{suffix}")
    }
}

/// Resolves a sanitised relative path safely underneath `download_dir`.
#[must_use]
pub fn resolve_safe_output_path(
    download_dir: &Path,
    raw_rel: &str,
    fallback_name: &str,
) -> PathBuf {
    let safe_rel = sanitize_relative_path(raw_rel, fallback_name);
    let mut out = download_dir.to_path_buf();
    for seg in safe_rel.split('/') {
        out.push(seg);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_traversal_drive_letters_and_reserved_names() {
        assert_eq!(
            sanitize_relative_path(r"C:\..\..\Windows\System32\CON.txt", "x"),
            "Windows/System32/_CON.txt"
        );
        assert_eq!(sanitize_file_name("../../evil/.."), "received-file");
        assert_eq!(sanitize_relative_path("/etc/\x07passwd", "x"), "etc/passwd");
    }

    #[test]
    fn handles_long_multibyte_utf8_paths_without_panicking() {
        let long_seg = "🚀".repeat(49); // 196 bytes each
        let deep = vec![long_seg; 7].join("/");
        let fallback = "é".repeat(30); // 60 bytes multi-byte UTF-8
        let safe = sanitize_relative_path(&deep, &fallback);
        assert!(!safe.is_empty());
        assert!(safe.len() <= 1024);

        // Regression test for cargo-fuzz crash on 67 * 0xFF replacement-char expansion (> 200 bytes)
        let mut crash_bytes = vec![0xFFu8; 67];
        crash_bytes.extend_from_slice(b" \x00\x08\x00!\x17?");
        let lossy = String::from_utf8_lossy(&crash_bytes);
        let single = sanitize_file_name(&lossy);
        assert!(!single.is_empty());
        assert!(single.len() <= 200);
    }
}
