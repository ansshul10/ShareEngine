#![no_main]

use libfuzzer_sys::fuzz_target;
use std::path::Path;
use turbo::sanitize::{resolve_safe_output_path, sanitize_file_name, sanitize_relative_path};
use turbo::transfer::parse_length_prefixed_control_frame;

fuzz_target!(|data: &[u8]| {
    if data.len() > 64 * 1024 {
        return;
    }
    let _ = parse_length_prefixed_control_frame(data);

    let lossy = String::from_utf8_lossy(data);
    let split_idx = data.len() / 2;
    let (raw_a, raw_b) = lossy.split_at(lossy.floor_char_boundary(split_idx.min(lossy.len())));

    let single = sanitize_file_name(&lossy);
    assert!(!single.is_empty());
    assert!(!single.contains('/') && !single.contains('\\'));
    assert!(single != "." && single != "..");

    let rel = sanitize_relative_path(raw_a, raw_b);
    assert!(!rel.is_empty());
    assert!(rel.split('/').all(|seg| !seg.is_empty() && seg != "." && seg != ".."));

    let root = Path::new("se-fuzz-root");
    let resolved = resolve_safe_output_path(root, raw_a, raw_b);
    assert!(resolved.starts_with(root));
    assert!(
        resolved
            .strip_prefix(root)
            .unwrap()
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    );
});

