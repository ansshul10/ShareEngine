//! Deterministic fuzz-corpus replay & mutation tests for untrusted wire/path parsers.
//! Mirrors `fuzz/fuzz_targets/*` inside `cargo test --workspace` on every platform.

use se_core::DataFrameHeader;
use se_proto::{
    ClientMessage, ServerMessage, TurboCancelRequest, TurboOpenFolderRequest, TurboRespondRequest,
    TurboSendRequest, TurboSessionRequest, TurboSettingsPatch,
};
use std::fs;
use std::path::{Path, PathBuf};
use turbo::sanitize::{resolve_safe_output_path, sanitize_file_name, sanitize_relative_path};
use turbo::transfer::parse_length_prefixed_control_frame;

struct XorShift64(u64);

impl XorShift64 {
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn mutate(&mut self, base: &[u8]) -> Vec<u8> {
        let mut buf = if base.is_empty() {
            vec![0x53, 1, 1, 0]
        } else {
            base.to_vec()
        };
        let ops = (self.next_u64() % 4) + 1;
        for _ in 0..ops {
            let op = self.next_u64() % 4;
            match op {
                0 if !buf.is_empty() => {
                    let idx = (self.next_u64() as usize) % buf.len();
                    buf[idx] ^= (self.next_u64() & 0xFF) as u8;
                }
                1 if buf.len() > 1 => {
                    let new_len = (self.next_u64() as usize) % buf.len();
                    buf.truncate(new_len);
                }
                2 => {
                    let add = ((self.next_u64() % 32) + 1) as usize;
                    for _ in 0..add {
                        buf.push((self.next_u64() & 0xFF) as u8);
                    }
                }
                _ => {
                    buf.push(0xF0);
                    buf.push(0x9F);
                    buf.push(0x9A);
                    buf.push(0x80);
                }
            }
        }
        buf
    }
}

fn load_corpus_files(subdir: &str) -> Vec<Vec<u8>> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../fuzz/corpus")
        .join(subdir);
    let mut seeds = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.path().is_file()
                && let Ok(bytes) = fs::read(entry.path())
            {
                seeds.push(bytes);
            }
        }
    }
    assert!(
        !seeds.is_empty(),
        "expected committed corpus seeds in {}",
        dir.display()
    );
    seeds
}

fn fuzz_step_frame(data: &[u8]) {
    if let Ok(hdr) = DataFrameHeader::decode(data) {
        let re = hdr.to_bytes();
        assert_eq!(DataFrameHeader::decode(&re).expect("roundtrip"), hdr);
    }
}

fn fuzz_step_proto(data: &[u8]) {
    let _ = serde_json::from_slice::<ClientMessage>(data);
    let _ = serde_json::from_slice::<ServerMessage>(data);
    let _ = serde_json::from_slice::<TurboSessionRequest>(data);
    let _ = serde_json::from_slice::<TurboSendRequest>(data);
    let _ = serde_json::from_slice::<TurboRespondRequest>(data);
    let _ = serde_json::from_slice::<TurboCancelRequest>(data);
    let _ = serde_json::from_slice::<TurboOpenFolderRequest>(data);
    let _ = serde_json::from_slice::<TurboSettingsPatch>(data);
}

fn fuzz_step_sanitize_and_ctrl(data: &[u8]) {
    let _ = parse_length_prefixed_control_frame(data);

    let lossy = String::from_utf8_lossy(data);
    let single = sanitize_file_name(&lossy);
    assert!(!single.is_empty());
    assert!(!single.contains('/') && !single.contains('\\'));
    assert!(single != "." && single != "..");

    let split = lossy.floor_char_boundary((data.len() / 2).min(lossy.len()));
    let (raw_a, raw_b) = lossy.split_at(split);
    let rel = sanitize_relative_path(raw_a, raw_b);
    assert!(!rel.is_empty());
    assert!(
        rel.split('/')
            .all(|seg| !seg.is_empty() && seg != ".." && seg != ".")
    );

    let root = Path::new("safe-root");
    let resolved = resolve_safe_output_path(root, raw_a, raw_b);
    assert!(resolved.starts_with(root));
    assert!(
        resolved
            .strip_prefix(root)
            .unwrap()
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
    );
}

#[test]
fn replays_fuzz_corpora_and_deterministic_mutations() {
    let frame_seeds = load_corpus_files("fuzz_frame_header");
    let proto_seeds = load_corpus_files("fuzz_signal_proto");
    let san_seeds = load_corpus_files("fuzz_sanitize_and_pack");

    for seed in &frame_seeds {
        fuzz_step_frame(seed);
    }
    for seed in &proto_seeds {
        fuzz_step_proto(seed);
    }
    for seed in &san_seeds {
        fuzz_step_sanitize_and_ctrl(seed);
    }

    let mut rng = XorShift64(0x5EED_F00D_CAFE_BEEF);
    for i in 0..5_000usize {
        let f_in = rng.mutate(&frame_seeds[i % frame_seeds.len()]);
        fuzz_step_frame(&f_in);

        let p_in = rng.mutate(&proto_seeds[i % proto_seeds.len()]);
        fuzz_step_proto(&p_in);

        let s_in = rng.mutate(&san_seeds[i % san_seeds.len()]);
        fuzz_step_sanitize_and_ctrl(&s_in);
    }
}

#[test]
fn reproduces_sanitize_multibyte_replacement_regression() {
    let mut crash_bytes = vec![0xFFu8; 67];
    crash_bytes.extend_from_slice(b" \x00\x08\x00!\x17?");
    fuzz_step_sanitize_and_ctrl(&crash_bytes);
}
