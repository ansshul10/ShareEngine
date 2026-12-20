//! Adaptive zstd compression heuristic mirroring Section 6.8 and Section 7.2.

use std::path::Path;

/// Threshold above which compression is disabled because CPU becomes the bottleneck.
pub const MAX_COMPRESSION_LINK_BPS: f64 = 600_000_000.0;

/// Minimum compressibility ratio (< 0.80 means at least 20% size savings).
pub const COMPRESSION_RATIO_CUTOFF: f64 = 0.80;

/// Sampling window (256 KiB).
pub const COMPRESSION_SAMPLE_BYTES: usize = 256 * 1024;

const SKIP_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "avif", "heic", "mp4", "mkv", "mov", "avi", "webm", "mp3",
    "aac", "flac", "ogg", "opus", "zip", "gz", "bz2", "xz", "zst", "7z", "rar", "tar", "pdf",
    "docx", "xlsx", "pptx", "apk", "dmg", "exe", "msi", "deb", "appimage",
];

/// Returns `true` for formats that are already entropy-coded or compressed.
#[must_use]
pub fn should_skip_compression_by_name(name: &str) -> bool {
    let Some(ext) = Path::new(name).extension().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    SKIP_EXTENSIONS.iter().any(|&item| item == lower)
}

/// Evaluates whether a `256 KiB` sample justifies `zstd` level-1 framing on the current link.
#[must_use]
pub fn evaluate_compression_sample(
    sample: &[u8],
    file_name: &str,
    allow_compression: bool,
    measured_link_bps: Option<f64>,
) -> (bool, Option<f64>) {
    if !allow_compression || sample.len() < 4096 || should_skip_compression_by_name(file_name) {
        return (false, None);
    }
    if let Some(bps) = measured_link_bps
        && bps >= MAX_COMPRESSION_LINK_BPS
    {
        return (false, None);
    }
    let slice = &sample[..sample.len().min(COMPRESSION_SAMPLE_BYTES)];
    let Ok(compressed) = zstd::bulk::compress(slice, 1) else {
        return (false, None);
    };
    let ratio = compressed.len() as f64 / slice.len() as f64;
    (ratio < COMPRESSION_RATIO_CUTOFF, Some(ratio))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_compressed_extensions_and_compresses_repetitive_data() {
        assert!(should_skip_compression_by_name("archive.zip"));
        assert!(should_skip_compression_by_name("movie.MKV"));
        assert!(!should_skip_compression_by_name("database.sql"));

        let zeros = vec![b'A'; 64 * 1024];
        let (enabled, ratio) =
            evaluate_compression_sample(&zeros, "logs.txt", true, Some(100_000_000.0));
        assert!(enabled);
        assert!(ratio.unwrap_or(1.0) < 0.2);

        let (disabled_fast, _) =
            evaluate_compression_sample(&zeros, "logs.txt", true, Some(700_000_000.0));
        assert!(!disabled_fast);
    }
}
