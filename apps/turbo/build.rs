use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;

fn find_windows_rc(target_arch: &str) -> Option<PathBuf> {
    if let Ok(path) = env::var("RC") {
        let candidate = PathBuf::from(path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    if let Ok(status) = Command::new("rc.exe").arg("/?").output()
        && !status.stdout.is_empty()
    {
        return Some(PathBuf::from("rc.exe"));
    }

    let arch_dir = match target_arch {
        "aarch64" => "arm64",
        "x86" => "x86",
        _ => "x64",
    };

    let program_files_x86 =
        env::var_os("ProgramFiles(x86)").unwrap_or_else(|| "C:\\Program Files (x86)".into());
    let kits_bin = Path::new(&program_files_x86).join("Windows Kits\\10\\bin");
    if let Ok(entries) = std::fs::read_dir(&kits_bin) {
        let mut versions: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        versions.sort();
        versions.reverse();
        for ver in versions {
            let candidate = ver.join(arch_dir).join("rc.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
            let fallback_x64 = ver.join("x64").join("rc.exe");
            if fallback_x64.is_file() {
                return Some(fallback_x64);
            }
        }
    }

    None
}

fn main() {
    println!("cargo:rerun-if-changed=packaging/app.rc");
    println!("cargo:rerun-if-changed=packaging/icons/shareengine-turbo.ico");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "windows" {
        return;
    }

    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();
    if target_env != "msvc" {
        return;
    }

    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_else(|_| "x86_64".to_string());
    let Some(rc_exe) = find_windows_rc(&target_arch) else {
        println!(
            "cargo:warning=Windows SDK rc.exe not found; shareengine-turbo.exe will be built without embedded icon resource"
        );
        return;
    };

    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR set"));
    let packaging_dir = manifest_dir.join("packaging");
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR set"));
    let res_path = out_dir.join("app.res");

    let output = Command::new(&rc_exe)
        .current_dir(&packaging_dir)
        .arg("/nologo")
        .arg("/fo")
        .arg(&res_path)
        .arg("app.rc")
        .output()
        .expect("invoke Windows SDK rc.exe");

    if !output.status.success() {
        panic!(
            "rc.exe failed ({}):\nstdout: {}\nstderr: {}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    println!(
        "cargo:rustc-link-arg-bin=shareengine-turbo={}",
        res_path.display()
    );
}
