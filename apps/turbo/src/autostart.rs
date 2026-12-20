//! Unprivileged "Start at login" registration across Windows, macOS, and Linux.

use anyhow::{Context, Result};
use std::path::Path;

#[cfg(target_os = "windows")]
use std::process::Command;

/// Applies or removes the current user's login autostart registration without admin rights.
pub fn set_start_at_login(enabled: bool, exe_path: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
        const VALUE_NAME: &str = "ShareEngineTurbo";
        if enabled {
            let cmd_val = format!("\"{}\"", exe_path.display());
            let status = Command::new("reg")
                .args([
                    "add", RUN_KEY, "/v", VALUE_NAME, "/t", "REG_SZ", "/d", &cmd_val, "/f",
                ])
                .status()
                .context("failed to run reg add")?;
            if !status.success() {
                anyhow::bail!("reg add failed with status {status}");
            }
        } else {
            let _ = Command::new("reg")
                .args(["delete", RUN_KEY, "/v", VALUE_NAME, "/f"])
                .status();
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        let home = std::env::var_os("HOME").context("HOME is not set")?;
        let dir = Path::new(&home).join("Library/LaunchAgents");
        write_macos_plist(&dir, enabled, exe_path)
    }

    #[cfg(target_os = "linux")]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| Path::new(&h).join(".config")))
            .context("HOME / XDG_CONFIG_HOME is not set")?;
        write_linux_desktop(&base.join("autostart"), enabled, exe_path)
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        let _ = (enabled, exe_path);
        Ok(())
    }
}

/// Writes or removes the macOS LaunchAgent plist under `agents_dir`.
pub fn write_macos_plist(agents_dir: &Path, enabled: bool, exe_path: &Path) -> Result<()> {
    let path = agents_dir.join("app.shareengine.turbo.plist");
    if enabled {
        std::fs::create_dir_all(agents_dir)?;
        let exe = exe_path.display();
        let plist = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
             <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
             <plist version=\"1.0\"><dict>\n\
             <key>Label</key><string>app.shareengine.turbo</string>\n\
             <key>ProgramArguments</key><array><string>{exe}</string></array>\n\
             <key>RunAtLoad</key><true/>\n\
             </dict></plist>\n"
        );
        std::fs::write(&path, plist)?;
    } else if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(())
}

/// Writes or removes the XDG autostart `.desktop` entry under `autostart_dir`.
pub fn write_linux_desktop(autostart_dir: &Path, enabled: bool, exe_path: &Path) -> Result<()> {
    let path = autostart_dir.join("shareengine-turbo.desktop");
    if enabled {
        std::fs::create_dir_all(autostart_dir)?;
        let exe = exe_path.display();
        let desktop = format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name=ShareEngine Turbo\n\
             Exec=\"{exe}\"\n\
             Terminal=false\n\
             X-GNOME-Autostart-enabled=true\n"
        );
        std::fs::write(&path, desktop)?;
    } else if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_files_write_and_remove_cleanly() {
        let dir = tempfile::tempdir().expect("tempdir");
        let exe = dir.path().join("shareengine-turbo");
        write_macos_plist(dir.path(), true, &exe).expect("write plist");
        assert!(dir.path().join("app.shareengine.turbo.plist").exists());
        write_macos_plist(dir.path(), false, &exe).expect("remove plist");
        assert!(!dir.path().join("app.shareengine.turbo.plist").exists());

        write_linux_desktop(dir.path(), true, &exe).expect("write desktop");
        assert!(dir.path().join("shareengine-turbo.desktop").exists());
        write_linux_desktop(dir.path(), false, &exe).expect("remove desktop");
        assert!(!dir.path().join("shareengine-turbo.desktop").exists());
    }
}
