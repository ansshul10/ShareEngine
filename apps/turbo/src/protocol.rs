//! Custom `shareengine://` OS protocol handler registration and single-instance wake-up.

use anyhow::Result;
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[cfg(target_os = "windows")]
use anyhow::Context;

/// Recognized action triggered via a `shareengine://` URI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProtocolAction {
    Start,
}

/// Validates and parses an incoming OS protocol argument cleanly.
#[must_use]
pub fn parse_protocol_action(raw: &str) -> Option<ProtocolAction> {
    let trimmed = raw.trim();
    if trimmed.len() > 512 {
        return None;
    }
    let prefix = "shareengine://";
    let rest = (trimmed.len() >= prefix.len()
        && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix))
    .then(|| &trimmed[prefix.len()..])?;
    let action = rest.split(['/', '?', '#']).next().unwrap_or("");
    if action.is_empty()
        || action.eq_ignore_ascii_case("start")
        || action.eq_ignore_ascii_case("open")
        || action.eq_ignore_ascii_case("connect")
    {
        return Some(ProtocolAction::Start);
    }
    None
}

/// Formats the Windows `HKCU\Software\Classes\shareengine\shell\open\command` value.
#[must_use]
pub fn format_windows_open_command(exe_path: &Path) -> String {
    format!("\"{}\" \"%1\"", exe_path.display())
}

/// Formats an XDG `.desktop` entry handling `x-scheme-handler/shareengine`.
#[must_use]
pub fn format_linux_desktop_entry(exe_path: &Path) -> String {
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=ShareEngine Turbo\n\
         Comment=High-speed LAN file transfer helper for ShareEngine\n\
         Exec=\"{}\" %u\n\
         Terminal=false\n\
         Categories=Network;FileTransfer;\n\
         MimeType=x-scheme-handler/shareengine;\n",
        exe_path.display()
    )
}

/// Registers the `shareengine://` custom protocol handler for the current user (no admin rights).
pub fn register_protocol_handler(exe_path: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;

        const BASE_KEY: &str = r"HKCU\Software\Classes\shareengine";
        let icon_val = format!("\"{}\",0", exe_path.display());
        let cmd_val = format_windows_open_command(exe_path);

        let entries: [(&str, Option<&str>, &str); 4] = [
            (BASE_KEY, None, "URL:ShareEngine Protocol"),
            (BASE_KEY, Some("URL Protocol"), ""),
            (&format!(r"{BASE_KEY}\DefaultIcon"), None, &icon_val),
            (&format!(r"{BASE_KEY}\shell\open\command"), None, &cmd_val),
        ];

        for (key, value_name, data) in entries {
            let mut cmd = Command::new("reg");
            cmd.args(["add", key]);
            if let Some(name) = value_name {
                cmd.args(["/v", name]);
            } else {
                cmd.arg("/ve");
            }
            cmd.args(["/t", "REG_SZ", "/d", data, "/f"]);
            let status = cmd.status().context("failed running reg.exe")?;
            if !status.success() {
                anyhow::bail!("reg add failed for {key} with status {status}");
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let data_home = std::env::var_os("XDG_DATA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| Path::new(&h).join(".local/share")));
        if let Some(base) = data_home {
            let apps_dir = base.join("applications");
            std::fs::create_dir_all(&apps_dir)?;
            let desktop_path = apps_dir.join("shareengine-turbo.desktop");
            std::fs::write(&desktop_path, format_linux_desktop_entry(exe_path))?;
            let _ = std::process::Command::new("xdg-mime")
                .args([
                    "default",
                    "shareengine-turbo.desktop",
                    "x-scheme-handler/shareengine",
                ])
                .status();
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = exe_path;
        Ok(())
    }
}

/// Probes loopback ports for an active ShareEngine Turbo daemon and sends a wake-up signal.
/// Returns `true` if an existing instance responded cleanly so the caller can exit cleanly.
pub async fn wake_existing_instance(explicit_loopback_port: Option<u16>) -> bool {
    let ports: Vec<u16> = match explicit_loopback_port {
        Some(p) => vec![p],
        None => (47821..=47830u16).collect(),
    };

    for port in ports {
        let addr = format!("127.0.0.1:{port}");
        let Ok(Ok(mut stream)) =
            tokio::time::timeout(Duration::from_millis(180), TcpStream::connect(&addr)).await
        else {
            continue;
        };
        let req = format!(
            "POST /v1/wake HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        if stream.write_all(req.as_bytes()).await.is_err() {
            continue;
        }
        let mut buf = Vec::with_capacity(512);
        let _ =
            tokio::time::timeout(Duration::from_millis(250), stream.read_to_end(&mut buf)).await;
        let text = String::from_utf8_lossy(&buf);
        if text.starts_with("HTTP/1.1 200") && text.contains("shareengine-turbo") {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_protocol_uris_and_rejects_noise() {
        assert_eq!(
            parse_protocol_action("shareengine://start"),
            Some(ProtocolAction::Start)
        );
        assert_eq!(
            parse_protocol_action("SHAREENGINE://Start/"),
            Some(ProtocolAction::Start)
        );
        assert_eq!(
            parse_protocol_action("shareengine://"),
            Some(ProtocolAction::Start)
        );
        assert_eq!(parse_protocol_action("http://127.0.0.1"), None);
        assert_eq!(parse_protocol_action("shareengine://unknown"), None);
    }

    #[test]
    fn formats_platform_protocol_registrations() {
        let exe = Path::new("/opt/shareengine/shareengine-turbo");
        let win_cmd = format_windows_open_command(exe);
        assert!(win_cmd.contains("shareengine-turbo"));
        assert!(win_cmd.ends_with("\"%1\""));

        let desktop = format_linux_desktop_entry(exe);
        assert!(desktop.contains("MimeType=x-scheme-handler/shareengine;"));
        assert!(desktop.contains("%u"));
    }
}
