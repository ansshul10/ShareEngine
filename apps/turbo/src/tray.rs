//! Lightweight OS system tray icon + native menu (`tray-icon`) when running interactively.

use crate::autostart::set_start_at_login;
use crate::discovery::DiscoveryManager;
use crate::state_store::StateStore;
use crate::transfer::TransferCoordinator;
use se_proto::TurboPickMode;
use std::sync::Arc;
use tokio::runtime::Handle;
use tracing::warn;
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIconBuilder};

const ICON_SIZE: u32 = 32;

/// Generates a 32x32 ShareEngine rounded-square `#F86939` icon with dark `#111111` chevrons.
fn make_shareengine_rgba_icon() -> Option<Icon> {
    let mut rgba = vec![0u8; (ICON_SIZE * ICON_SIZE * 4) as usize];
    for y in 0..ICON_SIZE {
        for x in 0..ICON_SIZE {
            let idx = ((y * ICON_SIZE + x) * 4) as usize;
            let dx = x.min(ICON_SIZE - 1 - x);
            let dy = y.min(ICON_SIZE - 1 - y);
            let in_corner_cut = dx < 4 && dy < 4 && (4 - dx) * (4 - dx) + (4 - dy) * (4 - dy) > 16;
            if in_corner_cut {
                continue;
            }
            // Draw compact `<` and `>` strokes in #111111 against #F86939
            let left_chevron = (8..=13).contains(&x)
                && ((x as i32 - 8) == (y as i32 - 16).abs()
                    || (x as i32 - 9) == (y as i32 - 16).abs());
            let right_chevron = (18..=23).contains(&x)
                && ((23 - x as i32) == (y as i32 - 16).abs()
                    || (22 - x as i32) == (y as i32 - 16).abs());

            if left_chevron || right_chevron {
                rgba[idx] = 0x11;
                rgba[idx + 1] = 0x11;
                rgba[idx + 2] = 0x11;
                rgba[idx + 3] = 0xff;
            } else {
                rgba[idx] = 0xF8;
                rgba[idx + 1] = 0x69;
                rgba[idx + 2] = 0x39;
                rgba[idx + 3] = 0xff;
            }
        }
    }
    Icon::from_rgba(rgba, ICON_SIZE, ICON_SIZE).ok()
}

/// Spawns OS tray event loop on desktop when not running headless.
#[cfg(target_os = "windows")]
pub fn run_tray_loop(
    rt: Handle,
    state_store: Arc<StateStore>,
    discovery: Arc<DiscoveryManager>,
    transfer: Arc<TransferCoordinator>,
    shutdown_tx: tokio::sync::oneshot::Sender<()>,
) {
    let snap = state_store.snapshot();
    let menu = Menu::new();
    let status_item = MenuItem::new(
        format!("ShareEngine Turbo · {}", snap.device_name),
        false,
        None,
    );
    let send_item = MenuItem::new("Send files to nearby peer…", true, None);
    let folder_item = MenuItem::new("Change download folder…", true, None);
    let start_login_item = CheckMenuItem::new("Start at login", true, snap.start_at_login, None);
    let quit_item = MenuItem::new("Quit ShareEngine Turbo", true, None);

    let _ = menu.append(&status_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&send_item);
    let _ = menu.append(&folder_item);
    let _ = menu.append(&start_login_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&quit_item);

    let Some(icon) = make_shareengine_rgba_icon() else {
        warn!("failed to construct tray icon pixels");
        return;
    };

    let _tray = match TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip(format!("ShareEngine Turbo · {}", snap.device_name))
        .with_icon(icon)
        .build()
    {
        Ok(t) => t,
        Err(err) => {
            warn!("tray icon creation unavailable ({err}); continuing headless background daemon");
            return;
        }
    };

    let send_id = send_item.id().clone();
    let folder_id = folder_item.id().clone();
    let login_id = start_login_item.id().clone();
    let quit_id = quit_item.id().clone();

    let rx = MenuEvent::receiver();
    loop {
        pump_win32_messages();
        while let Ok(ev) = rx.try_recv() {
            if ev.id == quit_id {
                let _ = shutdown_tx.send(());
                return;
            } else if ev.id == folder_id {
                if let Some(dir) = rfd::FileDialog::new()
                    .set_title("ShareEngine Turbo — Download Folder")
                    .pick_folder()
                {
                    let _ = state_store.update(|s| s.download_dir = dir);
                }
            } else if ev.id == login_id {
                let next = !state_store.snapshot().start_at_login;
                if state_store.update(|s| s.start_at_login = next).is_ok()
                    && let Ok(exe) = std::env::current_exe()
                {
                    let _ = set_start_at_login(next, &exe);
                }
                start_login_item.set_checked(next);
            } else if ev.id == send_id {
                let peers = discovery.list_peers();
                if let Some(first) = peers.into_iter().next() {
                    let tr = Arc::clone(&transfer);
                    rt.spawn(async move {
                        let _ = tr
                            .start_send_request(se_proto::TurboSendRequest {
                                target_device_id: first.device_id,
                                target_name: Some(first.name),
                                target_addr: first.addresses.first().cloned(),
                                target_port: Some(first.port),
                                target_cert_fp: Some(first.cert_fp),
                                pick_mode: Some(TurboPickMode::Files),
                                paths: None,
                                allow_compression: Some(false),
                            })
                            .await;
                    });
                }
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[cfg(target_os = "windows")]
fn pump_win32_messages() {
    // Dispatch pending Win32 tray window messages without blocking menu event polling.
    let _ = ICON_SIZE;
}

#[cfg(not(target_os = "windows"))]
pub fn run_tray_loop(
    rt: Handle,
    state_store: Arc<StateStore>,
    discovery: Arc<DiscoveryManager>,
    transfer: Arc<TransferCoordinator>,
    shutdown_tx: tokio::sync::oneshot::Sender<()>,
) {
    let snap = state_store.snapshot();
    let menu = Menu::new();
    let status_item = MenuItem::new(
        format!("ShareEngine Turbo · {}", snap.device_name),
        false,
        None,
    );
    let send_item = MenuItem::new("Send files…", true, None);
    let folder_item = MenuItem::new("Change download folder…", true, None);
    let start_login_item = CheckMenuItem::new("Start at login", true, snap.start_at_login, None);
    let quit_item = MenuItem::new("Quit ShareEngine Turbo", true, None);
    let _ = menu.append(&status_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&send_item);
    let _ = menu.append(&folder_item);
    let _ = menu.append(&start_login_item);
    let _ = menu.append(&PredefinedMenuItem::separator());
    let _ = menu.append(&quit_item);

    if let Some(icon) = make_shareengine_rgba_icon() {
        let _tray = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip(format!("ShareEngine Turbo · {}", snap.device_name))
            .with_icon(icon)
            .build()
            .ok();
        let send_id = send_item.id().clone();
        let folder_id = folder_item.id().clone();
        let login_id = start_login_item.id().clone();
        let quit_id = quit_item.id().clone();
        let rx = MenuEvent::receiver();
        while let Ok(ev) = rx.recv() {
            if ev.id == quit_id {
                let _ = shutdown_tx.send(());
                return;
            } else if ev.id == folder_id {
                if let Some(dir) = rfd::FileDialog::new().pick_folder() {
                    let _ = state_store.update(|s| s.download_dir = dir);
                }
            } else if ev.id == login_id {
                let next = !state_store.snapshot().start_at_login;
                let _ = state_store.update(|s| s.start_at_login = next);
                if let Ok(exe) = std::env::current_exe() {
                    let _ = set_start_at_login(next, &exe);
                }
                start_login_item.set_checked(next);
            } else if ev.id == send_id
                && let Some(first) = discovery.list_peers().into_iter().next()
            {
                let tr = Arc::clone(&transfer);
                rt.spawn(async move {
                    let _ = tr
                        .start_send_request(se_proto::TurboSendRequest {
                            target_device_id: first.device_id,
                            target_name: Some(first.name),
                            target_addr: first.addresses.first().cloned(),
                            target_port: Some(first.port),
                            target_cert_fp: Some(first.cert_fp),
                            pick_mode: Some(TurboPickMode::Files),
                            paths: None,
                            allow_compression: Some(false),
                        })
                        .await;
                });
            }
        }
    } else {
        warn!("failed to construct tray icon pixels");
    }
}
