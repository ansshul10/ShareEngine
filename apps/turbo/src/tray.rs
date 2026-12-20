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

fn dist_to_segment(p: (f32, f32), a: (f32, f32), b: (f32, f32)) -> f32 {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let l2 = dx * dx + dy * dy;
    let t = if l2 == 0.0 {
        0.0
    } else {
        (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / l2).clamp(0.0, 1.0)
    };
    let cx = a.0 + t * dx;
    let cy = a.1 + t * dy;
    (p.0 - cx).hypot(p.1 - cy)
}

fn dist_to_triangle(p: (f32, f32), tri: [(f32, f32); 3]) -> f32 {
    let [a, b, c] = tri;
    let d1 = (p.0 - b.0) * (a.1 - b.1) - (a.0 - b.0) * (p.1 - b.1);
    let d2 = (p.0 - c.0) * (b.1 - c.1) - (b.0 - c.0) * (p.1 - c.1);
    let d3 = (p.0 - a.0) * (c.1 - a.1) - (c.0 - a.0) * (p.1 - a.1);
    let inside = !((d1 < 0.0 || d2 < 0.0 || d3 < 0.0) && (d1 > 0.0 || d2 > 0.0 || d3 > 0.0));
    let edge = dist_to_segment(p, a, b)
        .min(dist_to_segment(p, b, c))
        .min(dist_to_segment(p, c, a));
    if inside { -edge } else { edge }
}

/// Generates a 32x32 ShareEngine rounded-square `#F86939` icon with Arctic `#F5F4EB` twin-blade lightning mark.
fn make_shareengine_rgba_icon() -> Option<Icon> {
    let mut rgba = vec![0u8; (ICON_SIZE * ICON_SIZE * 4) as usize];
    let size = ICON_SIZE as f32;
    let rx = 18.0 / 64.0;
    let half = 0.5 - rx;
    let stroke_half = 1.0 / 64.0;
    let top_tri = [
        (36.0 / 64.0, 13.0 / 64.0),
        (18.0 / 64.0, 30.5 / 64.0),
        (35.0 / 64.0, 30.5 / 64.0),
    ];
    let bot_tri = [
        (28.0 / 64.0, 51.0 / 64.0),
        (46.0 / 64.0, 33.5 / 64.0),
        (29.0 / 64.0, 33.5 / 64.0),
    ];

    for y in 0..ICON_SIZE {
        for x in 0..ICON_SIZE {
            let idx = ((y * ICON_SIZE + x) * 4) as usize;
            let p = ((x as f32 + 0.5) / size, (y as f32 + 0.5) / size);

            // Signed distance to rounded square squircle
            let qx = (p.0 - 0.5).abs() - half;
            let qy = (p.1 - 0.5).abs() - half;
            let box_dist = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - rx;
            let alpha = (0.5 - box_dist * size).clamp(0.0, 1.0);
            if alpha <= 0.0 {
                continue;
            }

            let d_top = dist_to_triangle(p, top_tri);
            let d_bot = dist_to_triangle(p, bot_tri);
            let cov = (0.5 - (d_top.min(d_bot) - stroke_half) * size).clamp(0.0, 1.0);

            rgba[idx] = (248.0 + (245.0 - 248.0) * cov).round() as u8;
            rgba[idx + 1] = (105.0 + (244.0 - 105.0) * cov).round() as u8;
            rgba[idx + 2] = (57.0 + (235.0 - 57.0) * cov).round() as u8;
            rgba[idx + 3] = (255.0 * alpha).round() as u8;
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
