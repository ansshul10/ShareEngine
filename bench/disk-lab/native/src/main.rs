use anyhow::{Context, Result};
use clap::Parser;
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tempfile::NamedTempFile;

#[derive(Debug, Parser)]
#[command(
    name = "disk-lab",
    about = "ShareEngine Phase 0 native disk write/read/hash benchmark"
)]
struct Cli {
    /// Directory where temporary benchmark files are created (deleted immediately after each test).
    #[arg(long)]
    dir: Option<PathBuf>,
    /// Payload size per test run in MiB.
    #[arg(long, default_value_t = 512)]
    bytes_mib: u64,
    /// Output directory for JSON and CSV results.
    #[arg(long, default_value = "bench/results")]
    out_dir: PathBuf,
}

#[derive(Debug, Serialize)]
struct DiskBenchResult {
    os: String,
    arch: String,
    operation: String,
    pattern: String,
    preallocated: bool,
    write_size_bytes: usize,
    total_bytes: u64,
    io_elapsed_ms: f64,
    flush_elapsed_ms: f64,
    total_elapsed_ms: f64,
    buffered_mb_per_s: f64,
    flushed_mb_per_s: f64,
}

fn positional_write_all(file: &File, mut offset: u64, mut data: &[u8]) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        while !data.is_empty() {
            let n = file.seek_write(data, offset)?;
            if n == 0 {
                anyhow::bail!("seek_write returned 0 bytes at offset {offset}");
            }
            data = &data[n..];
            offset += n as u64;
        }
        Ok(())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        while !data.is_empty() {
            let n = file.write_at(data, offset)?;
            if n == 0 {
                anyhow::bail!("write_at returned 0 bytes at offset {offset}");
            }
            data = &data[n..];
            offset += n as u64;
        }
        Ok(())
    }
}

fn make_offsets(total_bytes: u64, chunk_size: usize, out_of_order: bool) -> Vec<(u64, usize)> {
    let mut offsets = Vec::new();
    let mut pos = 0u64;
    while pos < total_bytes {
        let len = (total_bytes - pos).min(chunk_size as u64) as usize;
        offsets.push((pos, len));
        pos += len as u64;
    }
    if out_of_order {
        // Deterministic stride permutation simulating parallel streams completing out of order.
        let n = offsets.len();
        if n > 4 {
            let mut reordered = Vec::with_capacity(n);
            let stride = 7.min(n - 1);
            let mut visited = vec![false; n];
            let mut idx = 0usize;
            for _ in 0..n {
                while visited[idx] {
                    idx = (idx + 1) % n;
                }
                visited[idx] = true;
                reordered.push(offsets[idx]);
                idx = (idx + stride) % n;
            }
            return reordered;
        }
    }
    offsets
}

fn run_write_bench(
    dir: &Path,
    total_bytes: u64,
    write_size: usize,
    preallocate: bool,
    out_of_order: bool,
) -> Result<DiskBenchResult> {
    let tmp = NamedTempFile::new_in(dir).context("failed to create temp file")?;
    let path = tmp.path().to_path_buf();
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&path)
        .context("failed to open temp bench file")?;

    let payload = vec![0x5Au8; write_size];
    let offsets = make_offsets(total_bytes, write_size, out_of_order);

    let start_io = Instant::now();
    if preallocate {
        file.set_len(total_bytes)?;
        for (offset, len) in offsets {
            positional_write_all(&file, offset, &payload[..len])?;
        }
    } else {
        for (_offset, len) in offsets {
            file.write_all(&payload[..len])?;
        }
    }
    let io_ms = start_io.elapsed().as_secs_f64() * 1000.0;

    let start_flush = Instant::now();
    file.sync_all()?;
    let flush_ms = start_flush.elapsed().as_secs_f64() * 1000.0;
    let total_ms = io_ms + flush_ms;

    let buffered_mb_s = (total_bytes as f64 / 1_000_000.0) / (io_ms / 1000.0).max(1e-6);
    let flushed_mb_s = (total_bytes as f64 / 1_000_000.0) / (total_ms / 1000.0).max(1e-6);

    drop(file);
    drop(tmp);

    let pattern = if out_of_order {
        "out_of_order"
    } else {
        "sequential"
    };
    Ok(DiskBenchResult {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        operation: "write".to_string(),
        pattern: pattern.to_string(),
        preallocated: preallocate,
        write_size_bytes: write_size,
        total_bytes,
        io_elapsed_ms: io_ms,
        flush_elapsed_ms: flush_ms,
        total_elapsed_ms: total_ms,
        buffered_mb_per_s: buffered_mb_s,
        flushed_mb_per_s: flushed_mb_s,
    })
}

fn run_read_bench(
    dir: &Path,
    total_bytes: u64,
    chunk_size: usize,
    with_blake3: bool,
) -> Result<DiskBenchResult> {
    let tmp = NamedTempFile::new_in(dir)?;
    let path = tmp.path().to_path_buf();
    {
        let mut f = OpenOptions::new().write(true).open(&path)?;
        let buf = vec![0x3Cu8; 4 * 1024 * 1024];
        let mut rem = total_bytes;
        while rem > 0 {
            let n = rem.min(buf.len() as u64) as usize;
            f.write_all(&buf[..n])?;
            rem -= n as u64;
        }
        f.sync_all()?;
    }

    let mut file = File::open(&path)?;
    let mut read_buf = vec![0u8; chunk_size];
    let mut block_hashes = Vec::new();
    let start = Instant::now();
    loop {
        let mut filled = 0usize;
        while filled < chunk_size {
            let n = file.read(&mut read_buf[filled..])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        if with_blake3 {
            block_hashes.push(se_core::hash_block(&read_buf[..filled]));
        }
    }
    if with_blake3 {
        let _root = se_core::hash_block_hashes(&block_hashes);
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    let mb_s = (total_bytes as f64 / 1_000_000.0) / (elapsed_ms / 1000.0).max(1e-6);

    drop(file);
    drop(tmp);

    Ok(DiskBenchResult {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        operation: if with_blake3 {
            "read_blake3".to_string()
        } else {
            "read_only".to_string()
        },
        pattern: "sequential".to_string(),
        preallocated: true,
        write_size_bytes: chunk_size,
        total_bytes,
        io_elapsed_ms: elapsed_ms,
        flush_elapsed_ms: 0.0,
        total_elapsed_ms: elapsed_ms,
        buffered_mb_per_s: mb_s,
        flushed_mb_per_s: mb_s,
    })
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    let bench_dir = match cli.dir {
        Some(d) => {
            fs::create_dir_all(&d)?;
            d
        }
        None => std::env::temp_dir(),
    };
    let total_bytes = cli.bytes_mib * 1024 * 1024;
    println!(
        "Running native disk-lab in {} ({} MiB per case)...",
        bench_dir.display(),
        cli.bytes_mib
    );

    let mut results = Vec::new();

    // Small unpreallocated vs preallocated sequential writes
    for &sz in &[16 * 1024, 64 * 1024, 256 * 1024] {
        let res = run_write_bench(&bench_dir, total_bytes, sz, false, false)?;
        println!(
            "write seq prealloc=false size={}KiB -> buffered={:.1} MB/s flushed={:.1} MB/s",
            sz / 1024,
            res.buffered_mb_per_s,
            res.flushed_mb_per_s
        );
        results.push(res);

        let res_pre = run_write_bench(&bench_dir, total_bytes, sz, true, false)?;
        println!(
            "write seq prealloc=true  size={}KiB -> buffered={:.1} MB/s flushed={:.1} MB/s",
            sz / 1024,
            res_pre.buffered_mb_per_s,
            res_pre.flushed_mb_per_s
        );
        results.push(res_pre);
    }

    // Out-of-order small writes vs 4 MiB aligned block writes (sequential & out-of-order)
    for &(sz, ooo) in &[
        (64 * 1024, true),
        (256 * 1024, true),
        (1024 * 1024, false),
        (1024 * 1024, true),
        (se_core::DEFAULT_BLOCK_SIZE, false),
        (se_core::DEFAULT_BLOCK_SIZE, true),
        (8 * 1024 * 1024, false),
    ] {
        let res = run_write_bench(&bench_dir, total_bytes, sz, true, ooo)?;
        println!(
            "write {} prealloc=true size={}KiB -> buffered={:.1} MB/s flushed={:.1} MB/s",
            res.pattern,
            sz / 1024,
            res.buffered_mb_per_s,
            res.flushed_mb_per_s
        );
        results.push(res);
    }

    // Read-ahead + BLAKE3 hashing speed
    for &(sz, hash) in &[
        (1024 * 1024, false),
        (se_core::DEFAULT_BLOCK_SIZE, false),
        (1024 * 1024, true),
        (se_core::DEFAULT_BLOCK_SIZE, true),
    ] {
        let res = run_read_bench(&bench_dir, total_bytes, sz, hash)?;
        println!(
            "{} size={}KiB -> {:.1} MB/s",
            res.operation,
            sz / 1024,
            res.flushed_mb_per_s
        );
        results.push(res);
    }

    fs::create_dir_all(&cli.out_dir)?;
    let json_path = cli.out_dir.join("disk-native.json");
    fs::write(&json_path, serde_json::to_string_pretty(&results)?)?;

    let csv_path = cli.out_dir.join("disk-native.csv");
    let mut csv = File::create(&csv_path)?;
    writeln!(
        csv,
        "os,arch,operation,pattern,preallocated,write_size_bytes,total_bytes,io_elapsed_ms,flush_elapsed_ms,total_elapsed_ms,buffered_mb_per_s,flushed_mb_per_s"
    )?;
    for r in &results {
        writeln!(
            csv,
            "{},{},{},{},{},{},{},{:.3},{:.3},{:.3},{:.3},{:.3}",
            r.os,
            r.arch,
            r.operation,
            r.pattern,
            r.preallocated,
            r.write_size_bytes,
            r.total_bytes,
            r.io_elapsed_ms,
            r.flush_elapsed_ms,
            r.total_elapsed_ms,
            r.buffered_mb_per_s,
            r.flushed_mb_per_s
        )?;
    }

    println!(
        "Saved {} disk results to {}",
        results.len(),
        json_path.display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offsets_cover_entire_payload() {
        let seq = make_offsets(10 * 1024 * 1024 + 123, se_core::DEFAULT_BLOCK_SIZE, false);
        let sum_seq: usize = seq.iter().map(|(_, l)| *l).sum();
        assert_eq!(sum_seq, 10 * 1024 * 1024 + 123);

        let mut ooo = make_offsets(24 * 1024 * 1024, 1024 * 1024, true);
        assert_eq!(ooo.len(), 24);
        ooo.sort_by_key(|(off, _)| *off);
        for (i, (off, len)) in ooo.iter().enumerate() {
            assert_eq!(*off, (i * 1024 * 1024) as u64);
            assert_eq!(*len, 1024 * 1024);
        }
    }
}
