use crate::{
    ipc::{self, Streams},
    platform::{self, OverlayCapability, OverlaySupport},
    service::Service,
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tokio_util::sync::CancellationToken;

#[path = "capture.rs"]
mod capture;
#[path = "cursor_attention.rs"]
mod cursor_attention;
#[path = "edge_attachment.rs"]
mod edge_attachment;
#[path = "game_detector.rs"]
mod game_detector;
#[path = "game_session.rs"]
pub(crate) mod game_session;
#[path = "utterance.rs"]
mod utterance;
#[path = "walk.rs"]
mod walk;

const MODE_EVENT: &str = "companion://mode";
const OVERLAY_EVENT: &str = "companion://overlay";
const SERVICE_EVENT: &str = "companion://service";
const OVERLAY_WIDTH: f64 = 300.0;
const OVERLAY_HEIGHT: f64 = 360.0;

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Panel,
    Observe,
    Desktop,
    Hidden,
}

#[derive(Clone, Copy, Default, Serialize)]
struct WindowMode {
    mode: Mode,
    interactive: bool,
    revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'static str>,
}

#[derive(Default)]
struct WindowState {
    mode: WindowMode,
    overlay: Option<Value>,
    overlay_ready: bool,
    overlay_creation_failed: bool,
    desktop_placed: bool,
    walk: walk::WalkState,
    edge: Option<edge_attachment::Lease>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Geometry {
    width: f64,
    height: f64,
    x: Option<i32>,
    y: Option<i32>,
}

#[derive(Clone, Default)]
struct ShortcutStatus {
    assigned: Option<String>,
    detail: String,
}

#[derive(Default)]
struct Desktop {
    window: Mutex<WindowState>,
    reply_menu: Mutex<Option<MenuItem<tauri::Wry>>>,
    utterance: Mutex<utterance::BubbleState>,
    shortcut: Mutex<ShortcutStatus>,
    shortcut_update: tokio::sync::Mutex<()>,
    capture: capture::CaptureState,
    attention: cursor_attention::Attention,
    edge: edge_attachment::Transport,
    game: game_session::GameState,
    shutdown: CancellationToken,
    geometry_ready: AtomicBool,
    geometry_revision: AtomicU64,
    exiting: AtomicBool,
    ready_to_exit: AtomicBool,
    #[cfg(target_os = "linux")]
    portal_shortcut: Mutex<Option<platform::PortalShortcut>>,
}

#[derive(Serialize)]
pub struct Diagnostics {
    os: &'static str,
    session: String,
    mode: Mode,
    click_through: bool,
    utterance_available: bool,
    cursor_attention: cursor_attention::AttentionDiagnostics,
    overlay: OverlayDiagnostics,
    capture_available: bool,
    capture_may_save_file: bool,
    capture_window: bool,
    capture_display: bool,
    capture_requires_source: bool,
    capture_detail: String,
    shortcut: Option<String>,
    shortcut_detail: String,
    service_ready: bool,
    service_error: Option<String>,
}

#[derive(Serialize)]
struct OverlayDiagnostics {
    #[serde(flatten)]
    support: OverlaySupport,
    readiness: bool,
    can_pin: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    scale_limit: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'static str>,
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "Основное окно недоступно.".into())
}

fn overlay_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("overlay")
        .ok_or_else(|| "Окно героини недоступно.".into())
}

fn create_overlay(app: &AppHandle) -> tauri::Result<()> {
    if platform::overlay_support(app).topmost == OverlayCapability::Unavailable {
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Companion Lab · Компактный режим")
        .inner_size(OVERLAY_WIDTH, OVERLAY_HEIGHT)
        .min_inner_size(1.0, 1.0)
        .max_inner_size(800.0, 950.0)
        .transparent(true)
        .background_color(tauri::webview::Color(0, 0, 0, 0))
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .focusable(false)
        .visible(false)
        .skip_taskbar(true)
        .disable_drag_drop_handler()
        .build()?;
    let _ = window.set_visible_on_all_workspaces(true);
    #[cfg(any(windows, target_os = "linux"))]
    let _ = window.hide_menu();
    #[cfg(target_os = "linux")]
    {
        if let Some(screen) = gtk::gdk::Screen::default() {
            let handle = app.clone();
            screen.connect_composited_changed(move |screen| {
                let mode = handle.state::<Desktop>().window.lock().unwrap().mode.mode;
                if matches!(mode, Mode::Observe | Mode::Desktop) && !screen.is_composited() {
                    let _ = set_mode(&handle, mode, false);
                }
            });
        }
    }
    Ok(())
}

fn requested_overlay_scale(view: Option<&Value>) -> f64 {
    view.and_then(|view| view["scale"].as_f64())
        .filter(|value| value.is_finite())
        .unwrap_or(1.0)
        .clamp(0.5, 2.0)
}

fn fit_overlay_scale(requested: f64, width: f64, height: f64) -> f64 {
    requested.min(width / OVERLAY_WIDTH).min(height / OVERLAY_HEIGHT)
}

fn overlay_metrics(window: &WebviewWindow, requested: f64) -> Option<(tauri::Monitor, f64)> {
    if platform::wayland() {
        return None;
    }
    let monitor = window.current_monitor().ok().flatten()
        .or_else(|| window.primary_monitor().ok().flatten())?;
    let dpi = monitor.scale_factor();
    let size = monitor.work_area().size;
    if !(0.5..=8.0).contains(&dpi) || size.width == 0 || size.height == 0 {
        return None;
    }
    let effective = fit_overlay_scale(requested, f64::from(size.width) / dpi, f64::from(size.height) / dpi);
    Some((monitor, effective))
}

fn resize_overlay(window: &WebviewWindow, requested: f64) -> Result<(), String> {
    let Some((monitor, fitted)) = overlay_metrics(window, requested) else { return Ok(()) };
    let dpi = monitor.scale_factor();
    let work = monitor.work_area();
    let size = PhysicalSize::new((OVERLAY_WIDTH * fitted * dpi).round() as u32,
        (OVERLAY_HEIGHT * fitted * dpi).round() as u32);
    let previous = window.inner_size().map_err(|error| error.to_string())?;
    let position = window.outer_position().map_err(|error| error.to_string())?;
    let left = i64::from(work.position.x);
    let top = i64::from(work.position.y);
    let x = i64::from(position.x) + (i64::from(previous.width) - i64::from(size.width)) / 2;
    let y = i64::from(position.y) + i64::from(previous.height) - i64::from(size.height);
    let origin = PhysicalPosition::new(
        x.clamp(left, left + i64::from(work.size.width.saturating_sub(size.width))) as i32,
        y.clamp(top, top + i64::from(work.size.height.saturating_sub(size.height))) as i32,
    );
    if previous != size {
        window.set_size(size).map_err(|error| error.to_string())?;
    }
    if window.outer_position().ok() != Some(origin) {
        window.set_position(origin).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn keep_on_monitor(window: &WebviewWindow, preferred: Option<PhysicalPosition<i32>>) {
    if platform::wayland() {
        return;
    }
    let Ok(size) = window.outer_size() else {
        return;
    };
    let position = preferred.or_else(|| window.outer_position().ok());
    let monitors = window.available_monitors().unwrap_or_default();
    let monitor = position
        .and_then(|p| {
            monitors
                .iter()
                .find(|monitor| {
                    let origin = monitor.position();
                    let extent = monitor.size();
                    let center_x = i64::from(p.x) + i64::from(size.width) / 2;
                    let center_y = i64::from(p.y) + i64::from(size.height) / 2;
                    center_x >= i64::from(origin.x)
                        && center_x < i64::from(origin.x) + i64::from(extent.width)
                        && center_y >= i64::from(origin.y)
                        && center_y < i64::from(origin.y) + i64::from(extent.height)
                })
                .cloned()
        })
        .or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let area = monitor.work_area();
    let x = i64::from(area.position.x);
    let y = i64::from(area.position.y);
    let max_x = x + i64::from(area.size.width.saturating_sub(size.width));
    let max_y = y + i64::from(area.size.height.saturating_sub(size.height));
    let position = position.unwrap_or(PhysicalPosition::new(
        (max_x - 20).max(x) as i32,
        (max_y - 20).max(y) as i32,
    ));
    let clipped = PhysicalPosition::new(
        i64::from(position.x).clamp(x, max_x) as i32,
        i64::from(position.y).clamp(y, max_y) as i32,
    );
    if preferred.is_some() || window.outer_position().ok() != Some(clipped) {
        let _ = window.set_position(clipped);
    }
}

fn observation_limit(
    support: OverlaySupport,
    ready: bool,
    creation_failed: bool,
) -> Option<&'static str> {
    if support.topmost != OverlayCapability::Supported {
        Some("В этом сеансе недоступен верхний слой для героини.")
    } else if support.transparency != OverlayCapability::Supported {
        Some("Для прозрачного окна героини нужен доступный композитор.")
    } else if support.click_through != OverlayCapability::Supported {
        Some("В этом сеансе недоступен безопасный пропуск ввода.")
    } else if creation_failed {
        Some("Не удалось создать прозрачное окно героини.")
    } else if !ready {
        Some("Окно героини ещё готовится.")
    } else {
        None
    }
}

#[cfg(test)]
mod observation_tests {
    use super::*;

    #[test]
    fn overlay_size_keeps_proportions_and_clamps_to_the_work_area() {
        for requested in [0.5, 1.0, 1.5, 2.0] {
            assert_eq!(fit_overlay_scale(requested, 1920.0, 1080.0), requested);
        }
        assert_eq!(fit_overlay_scale(2.0, 450.0, 800.0), 1.5);
        assert_eq!(fit_overlay_scale(2.0, 900.0, 450.0), 1.25);
        let sizes = [1080.0, 680.0, 1080.0].map(|height| {
            let scale = fit_overlay_scale(2.0, 1920.0, height);
            ((OVERLAY_WIDTH * scale).round(), (OVERLAY_HEIGHT * scale).round())
        });
        assert_eq!(sizes, [(600.0, 720.0), (567.0, 680.0), (600.0, 720.0)]);
    }

    #[test]
    fn observation_requires_each_native_capability_and_a_ready_view() {
        let supported = OverlaySupport {
            transparency: OverlayCapability::Supported,
            topmost: OverlayCapability::Supported,
            click_through: OverlayCapability::Supported,
            selective_input: OverlayCapability::Unavailable,
        };
        assert_eq!(observation_limit(supported, true, false), None);
        assert!(observation_limit(supported, false, false).is_some());
        assert!(observation_limit(supported, false, true).is_some());
        assert!(
            observation_limit(
                OverlaySupport {
                    transparency: OverlayCapability::Unverified,
                    ..supported
                },
                true,
                false,
            )
            .is_some()
        );
        assert!(
            observation_limit(
                OverlaySupport {
                    topmost: OverlayCapability::Unavailable,
                    ..supported
                },
                true,
                false,
            )
            .is_some()
        );
        assert!(
            observation_limit(
                OverlaySupport {
                    click_through: OverlayCapability::Unverified,
                    ..supported
                },
                true,
                false,
            )
            .is_some()
        );
    }
}

fn show_panel(app: &AppHandle, main: &WebviewWindow) -> tauri::Result<()> {
    if let Some(overlay) = app.get_webview_window("overlay") {
        overlay.hide()?;
    }
    main.show()?;
    main.unminimize()?;
    main.set_focus()
}

fn show_observation(app: &AppHandle, main: &WebviewWindow) -> Result<(), &'static str> {
    let desktop = app.state::<Desktop>();
    let (ready, creation_failed) = {
        let state = desktop.window.lock().unwrap();
        (state.overlay_ready, state.overlay_creation_failed)
    };
    if let Some(detail) = observation_limit(platform::overlay_support(app), ready, creation_failed)
    {
        return Err(detail);
    }
    let overlay = app
        .get_webview_window("overlay")
        .ok_or("Прозрачное окно героини недоступно.")?;
    overlay
        .set_focusable(false)
        .map_err(|_| "Не удалось отключить фокус окна героини.")?;
    platform::enable_overlay_passthrough(&overlay)
        .map_err(|_| "Не удалось включить сквозной ввод для окна героини.")?;
    let (scale, pinned_monitor) = {
        let state = desktop.window.lock().unwrap();
        let pinned = state.overlay.as_ref().and_then(|view| {
            let walk = &view["walk"];
            (walk["walk_pinned"] == true).then(|| walk["pinned_anchor"]["monitor"].as_str()
                .or_else(|| walk["walk_home"]["monitor"].as_str())).flatten().map(str::to_owned)
        });
        (requested_overlay_scale(state.overlay.as_ref()), pinned)
    };
    if let Some(monitor) = pinned_monitor.as_deref() {
        walk::choose_pin_monitor(&overlay, monitor);
    }
    resize_overlay(&overlay, scale).map_err(|_| "Не удалось подобрать размер окна героини.")?;
    overlay
        .set_always_on_top(true)
        .map_err(|_| "Не удалось включить верхний слой для героини.")?;
    keep_on_monitor(&overlay, None);
    overlay
        .show()
        .map_err(|_| "Не удалось показать прозрачное окно героини.")?;
    main.minimize()
        .map_err(|_| "Не удалось свернуть основную панель.")?;
    Ok(())
}

fn set_mode(app: &AppHandle, mode: Mode, restore: bool) -> Result<WindowMode, String> {
    let state = app.state::<Desktop>();
    if mode == Mode::Hidden {
        game_session::stop(app, None);
    } else if mode != Mode::Panel {
        game_session::discard_configuration(app);
    }
    if !restore && !state.capture.is_running() && matches!(mode, Mode::Observe | Mode::Desktop) {
        let current = {
            let window = state.window.lock().unwrap();
            (window.mode.mode == mode && window.overlay_ready && !window.overlay_creation_failed
                && (mode == Mode::Observe || window.walk.mask_ready())).then_some(window.mode)
        };
        if let Some(current) = current {
            if overlay_window(app).is_ok_and(|overlay| overlay.is_visible().unwrap_or(false))
                && platform::overlay_support(app).can_observe()
                && (mode == Mode::Observe || platform::selective_overlay_input(app))
            {
                return Ok(current);
            }
        }
    }
    utterance::clear(app);
    if !restore {
        state.capture.invalidate();
    }
    let main = main_window(app)?;
    let revision = {
        let mut window = state.window.lock().unwrap();
        window.walk.scene_changed();
        window.mode.revision.wrapping_add(1)
    };
    let mut next = WindowMode {
        mode,
        interactive: false,
        revision,
        detail: None,
    };
    let result = match mode {
        Mode::Panel => show_panel(app, &main),
        Mode::Observe => match show_observation(app, &main) {
            Ok(()) => Ok(()),
            Err(detail) => {
                next.mode = Mode::Panel;
                next.detail = Some(detail);
                show_panel(app, &main)
            }
        },
        Mode::Desktop => match show_observation(app, &main) {
            Ok(()) => {
                if platform::selective_overlay_input(app) {
                    let (place_at_corner, preferred) = {
                        let mut window = state.window.lock().unwrap();
                        let first = !window.desktop_placed;
                        window.desktop_placed = true;
                        let (pinned, preferred) = window.overlay.as_ref().map(|view| {
                            let walk = &view["walk"];
                            (walk["walk_pinned"] == true, walk["walk_home"]["monitor"].as_str().map(str::to_owned))
                        }).unwrap_or_default();
                        (first && !pinned, preferred)
                    };
                    if place_at_corner {
                        if let Ok(window) = overlay_window(app) {
                            let _ = walk::lower_corner(&window, preferred.as_deref());
                        }
                    }
                    next.interactive = true;
                } else {
                    next.mode = Mode::Observe;
                    next.detail = Some(
                        "В этом сеансе доступно наблюдение. Нативный ввод по силуэту недоступен.",
                    );
                }
                Ok(())
            }
            Err(detail) => {
                next.mode = Mode::Panel;
                next.detail = Some(detail);
                show_panel(app, &main)
            }
        },
        Mode::Hidden => {
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.hide();
            }
            main.minimize()
        }
    };
    result.map_err(|error| format!("Не удалось переключить окно ({error})."))?;
    state.window.lock().unwrap().mode = next;
    let _ = app.emit_to("main", MODE_EVENT, next);
    let _ = app.emit_to("overlay", MODE_EVENT, next);
    Ok(next)
}

#[tauri::command]
fn set_window_mode(app: AppHandle, mode: Mode) -> Result<WindowMode, String> {
    set_mode(&app, mode, false)
}

#[tauri::command]
fn overlay_ready(window: WebviewWindow, state: State<'_, Desktop>) {
    if window.label() == "overlay" {
        state.window.lock().unwrap().overlay_ready = true;
    }
}

fn snapshot(state: &WindowState) -> Option<Value> {
    let mut view = state.overlay.clone()?;
    view["interactive"] = json!(state.mode.interactive);
    view["mode"] = json!(state.mode.mode);
    view["revision"] = json!(state.mode.revision);
    Some(view)
}

#[tauri::command]
fn overlay_snapshot(state: State<'_, Desktop>) -> Option<Value> {
    snapshot(&state.window.lock().unwrap())
}

#[tauri::command]
fn publish_overlay(app: AppHandle, window: WebviewWindow, mut state: Value) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Состояние героини публикует только панель.".into());
    }
    if !state.is_object() || state.to_string().len() > 8192 {
        return Err("Слишком много данных для компактного окна.".into());
    }
    if let Some(payload) = state.as_object_mut() {
        payload.retain(|key, _| {
            matches!(
                key.as_str(),
                "avatar" | "name" | "scale" | "mood" | "animation" | "walk"
            ) || key == "reply_ready"
        });
        if payload.get("reply_ready").is_some_and(|value| !value.is_boolean()) {
            payload.remove("reply_ready");
        }
    }
    let desktop = app.state::<Desktop>();
    let (view, clear_input, geometry_changed, resize, reply_changed) = {
        let mut window = desktop.window.lock().unwrap();
        let WindowState {
            overlay,
            walk,
            mode,
            ..
        } = &mut *window;
        let geometry_changed = walk::accept_snapshot(walk, overlay.as_ref(), &state);
        let clear_input = geometry_changed && mode.mode == Mode::Desktop;
        if geometry_changed {
            mode.revision = mode.revision.wrapping_add(1);
        }
        let scale = requested_overlay_scale(Some(&state));
        let resize = (matches!(mode.mode, Mode::Observe | Mode::Desktop)
            && requested_overlay_scale(overlay.as_ref()) != scale).then_some(scale);
        let reply_ready = state["reply_ready"] == true;
        let reply_changed = (overlay.as_ref().is_some_and(|view| view["reply_ready"] == true) != reply_ready)
            .then_some(reply_ready);
        window.overlay = Some(state);
        (snapshot(&window), clear_input, geometry_changed, resize, reply_changed)
    };
    if let Some(enabled) = reply_changed {
        let item = desktop.reply_menu.lock().unwrap().clone();
        if let Some(item) = item { let _ = item.set_enabled(enabled); }
    }
    if let Some(view) = &view {
        utterance::scene_changed(&app, view);
    }
    if geometry_changed {
        utterance::geometry_changed(&app);
    }
    if let Some(window) = app.get_webview_window("overlay") {
        if clear_input {
            let _ = platform::set_overlay_input(&window, &[]);
        }
        if let Some(scale) = resize {
            resize_overlay(&window, scale)?;
        }
        app.emit_to("overlay", OVERLAY_EVENT, view)
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn refresh_overlay_revision(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let mode = {
        let mut state = desktop.window.lock().unwrap();
        state.mode.revision = state.mode.revision.wrapping_add(1);
        state.mode
    };
    if mode.mode == Mode::Desktop {
        if let Ok(overlay) = overlay_window(app) {
            let _ = platform::set_overlay_input(&overlay, &[]);
        }
    }
    utterance::geometry_changed(app);
    let _ = app.emit_to("overlay", MODE_EVENT, mode);
}

fn maintain_overlay(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    if desktop.capture.is_running() { return; }
    let requested = {
        let window = desktop.window.lock().unwrap();
        if !matches!(window.mode.mode, Mode::Observe | Mode::Desktop) {
            return;
        }
        requested_overlay_scale(window.overlay.as_ref())
    };
    if let Ok(overlay) = overlay_window(app) {
        let _ = resize_overlay(&overlay, requested);
    }
    if walk::refresh_display(app) {
        refresh_overlay_revision(app);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Left,
    Right,
    Up,
    Down,
}

#[tauri::command]
fn move_overlay(app: AppHandle, direction: Direction, step: i32) -> Result<(), String> {
    if platform::wayland() {
        return Err("В этой среде положение компактного окна назначает рабочий стол.".into());
    }
    let window = overlay_window(&app)?;
    app.state::<Desktop>()
        .window
        .lock()
        .unwrap()
        .walk
        .invalidate();
    let current = window.outer_position().map_err(|error| error.to_string())?;
    let factor = window.scale_factor().unwrap_or(1.0);
    let step = (f64::from(step.clamp(1, 200)) * factor).round() as i32;
    let next = match direction {
        Direction::Left => PhysicalPosition::new(current.x.saturating_sub(step), current.y),
        Direction::Right => PhysicalPosition::new(current.x.saturating_add(step), current.y),
        Direction::Up => PhysicalPosition::new(current.x, current.y.saturating_sub(step)),
        Direction::Down => PhysicalPosition::new(current.x, current.y.saturating_add(step)),
    };
    keep_on_monitor(&window, Some(next));
    refresh_overlay_revision(&app);
    Ok(())
}

#[tauri::command]
async fn desktop_diagnostics(app: AppHandle) -> Diagnostics {
    let desktop = app.state::<Desktop>();
    let (mode, readiness, creation_failed, mask_ready, can_pin) = {
        let window = desktop.window.lock().unwrap();
        (
            window.mode,
            window.overlay_ready,
            window.overlay_creation_failed,
            window.walk.mask_ready(),
            window.walk.can_pin(),
        )
    };
    let shortcut = desktop.shortcut.lock().unwrap().clone();
    #[cfg(target_os = "linux")]
    let shortcut = if let Some(portal) = desktop.portal_shortcut.lock().unwrap().as_ref() {
        let assigned = portal.assignment();
        let detail = if assigned.is_some() {
            shortcut.detail
        } else {
            "Портал отозвал сочетание. Используй главное окно или меню.".into()
        };
        ShortcutStatus { assigned, detail }
    } else {
        shortcut
    };
    let info = platform::capture_info().await;
    let service_error = app.state::<Service>().connection().await.err();
    let mut support = platform::overlay_support_async(&app).await;
    let utterance_available = support.can_observe() && utterance::created(&app);
    let scale_limit = overlay_window(&app).ok()
        .and_then(|window| overlay_metrics(&window, 2.0).map(|(_, scale)| scale));
    let detail = mode
        .detail
        .or_else(|| observation_limit(support, readiness, creation_failed));
    if mode.mode == Mode::Observe && support.can_observe() {
        support.topmost = OverlayCapability::Configured;
        support.click_through = OverlayCapability::Configured;
    }
    if mode.mode == Mode::Desktop
        && mask_ready
        && support.selective_input == OverlayCapability::Supported
    {
        support.selective_input = OverlayCapability::Configured;
    }
    Diagnostics {
        os: std::env::consts::OS,
        session: platform::session_description(),
        mode: mode.mode,
        click_through: support.click_through == OverlayCapability::Configured
            || (mode.mode == Mode::Panel && detail.is_none()),
        utterance_available,
        cursor_attention: cursor_attention::diagnostics(&app),
        overlay: OverlayDiagnostics {
            support,
            readiness,
            can_pin,
            scale_limit,
            detail,
        },
        capture_available: info.window || info.display,
        capture_may_save_file: false,
        capture_window: info.window,
        capture_display: info.display,
        capture_requires_source: info.requires_source,
        capture_detail: info.detail,
        shortcut: shortcut.assigned,
        shortcut_detail: shortcut.detail,
        service_ready: service_error.is_none(),
        service_error,
    }
}

async fn on_ui<T: Send + 'static>(
    app: &AppHandle,
    task: impl FnOnce(&AppHandle) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(task(&handle));
    })
    .map_err(|_| "Окно приложения недоступно.")?;
    receive.await.map_err(|_| "Окно приложения недоступно.")?
}

async fn apply_shortcut(app: &AppHandle, shortcut: Option<String>, prompt: bool) {
    let desktop = app.state::<Desktop>();
    let _update = desktop.shortcut_update.lock().await;
    let shortcut = shortcut.filter(|text| !text.trim().is_empty());
    if shortcut.as_ref().is_some_and(|text| text.len() > 100) {
        desktop.shortcut.lock().unwrap().detail = "Сочетание слишком длинное.".into();
        return;
    }
    #[cfg(target_os = "linux")]
    if platform::wayland() {
        let activated = app.clone();
        let result = platform::bind_portal_shortcut(shortcut, prompt, move || {
            toggle_from_system(&activated)
        })
        .await;
        let status = match result {
            Ok(Some((session, assignment))) => {
                desktop.portal_shortcut.lock().unwrap().replace(session);
                ShortcutStatus {
                    assigned: Some(assignment),
                    detail: "Клавиши назначены порталом рабочего стола.".into(),
                }
            }
            Ok(None) => {
                desktop.portal_shortcut.lock().unwrap().take();
                ShortcutStatus {
                    assigned: None,
                    detail: "Глобальное сочетание выключено.".into(),
                }
            }
            Err(error) => {
                desktop.shortcut.lock().unwrap().detail = error;
                return;
            }
        };
        *desktop.shortcut.lock().unwrap() = status;
        return;
    }
    let previous = desktop.shortcut.lock().unwrap().assigned.clone();
    if previous != shortcut {
        let handle = app.clone();
        let applied = tokio::task::spawn_blocking(move || {
            let manager = handle.global_shortcut();
            if let Some(proposed) = shortcut.as_deref() {
                manager
                    .register(proposed)
                    .map_err(|_| "Сочетание некорректно, занято или недоступно.")?;
            }
            if let Some(old) = previous.as_deref() {
                if manager.unregister(old).is_err() {
                    if let Some(proposed) = shortcut.as_deref() {
                        let _ = manager.unregister(proposed);
                    }
                    return Err("Не удалось освободить прежнее сочетание.".into());
                }
            }
            Ok(shortcut)
        })
        .await
        .unwrap_or_else(|_| Err("Системная регистрация сочетания недоступна.".into()));
        match applied {
            Ok(assigned) => {
                let detail = if assigned.is_some() {
                    "Глобальное сочетание назначено."
                } else {
                    "Глобальное сочетание выключено."
                };
                *desktop.shortcut.lock().unwrap() = ShortcutStatus {
                    assigned,
                    detail: detail.into(),
                };
            }
            Err(error) => {
                desktop.shortcut.lock().unwrap().detail = error;
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = prompt;
}

#[tauri::command]
async fn configure_shortcut(app: AppHandle, shortcut: Option<String>) -> Diagnostics {
    apply_shortcut(&app, shortcut, true).await;
    desktop_diagnostics(app).await
}

fn toggle_from_system(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let mode = handle.state::<Desktop>().window.lock().unwrap().mode.mode;
        let next = if mode == Mode::Panel {
            Mode::Observe
        } else {
            Mode::Panel
        };
        let _ = set_mode(&handle, next, false);
    });
}

fn menu_action(app: &AppHandle, id: &str) {
    if utterance::menu_action(app, id) || game_session::menu_action(app, id) {
        return;
    }
    let action = match id {
        "walk-run" => Some(walk::Action::Walk),
        "walk-inspect" => Some(walk::Action::Inspect),
        "walk-stop" => Some(walk::Action::Stop),
        "walk-home" => Some(walk::Action::Home),
        "walk-pin" => Some(walk::Action::Pin),
        "walk-auto" => Some(walk::Action::Auto),
        "walk-corner" => Some(walk::Action::Corner),
        _ => None,
    };
    if let Some(action) = action {
        let _ = walk::dispatch(app, action);
        return;
    }
    let mode = match id {
        "panel" => Mode::Panel,
        "observe" => Mode::Observe,
        "desktop" => Mode::Desktop,
        "hide" => Mode::Hidden,
        "quit" => {
            app.exit(0);
            return;
        }
        _ => return,
    };
    let _ = set_mode(app, mode, false);
}

fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let command = |id, title| MenuItem::with_id(app, id, title, true, None::<&str>);
    let panel = command("panel", "Открыть панель")?;
    let observe = command("observe", "Компактный режим")?;
    let desktop = command("desktop", "Рабочий стол")?;
    let hide = command("hide", "Скрыть героиню")?;
    let quit = MenuItem::with_id(app, "quit", "Выйти", true, Some("CmdOrCtrl+Q"))?;
    let speech_commands = utterance::MENU
        .into_iter()
        .map(|(id, title)| command(id, title))
        .collect::<Result<Vec<_>, _>>()?;
    let reply = MenuItem::with_id(app, "open-reply", "Ответ готов", false, None::<&str>)?;
    let tray_menu = Menu::with_items(app, &[&panel, &desktop, &observe, &hide])?;
    for item in &speech_commands {
        tray_menu.append(item)?;
    }
    tray_menu.append(&reply)?;
    game_session::configure_tray(app, &tray_menu)?;
    tray_menu.append(&quit)?;
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::{PredefinedMenuItem, Submenu};
        let application = Submenu::with_items(
            app,
            "Companion Lab",
            true,
            &[&panel, &desktop, &observe, &hide],
        )?;
        for item in &speech_commands {
            application.append(item)?;
        }
        application.append(&reply)?;
        application.append(&quit)?;
        let undo = PredefinedMenuItem::undo(app, None)?;
        let redo = PredefinedMenuItem::redo(app, None)?;
        let cut = PredefinedMenuItem::cut(app, None)?;
        let copy = PredefinedMenuItem::copy(app, None)?;
        let paste = PredefinedMenuItem::paste(app, None)?;
        let select = PredefinedMenuItem::select_all(app, None)?;
        let edit = Submenu::with_items(
            app,
            "Правка",
            true,
            &[&undo, &redo, &cut, &copy, &paste, &select],
        )?;
        app.set_menu(Menu::with_items(app, &[&application, &edit])?)?;
    }
    #[cfg(not(target_os = "macos"))]
    app.set_menu(tray_menu.clone())?;
    *app.state::<Desktop>().reply_menu.lock().unwrap() = Some(reply);
    app.on_menu_event(|app, event| menu_action(app, event.id().as_ref()));
    if let Some(icon) = app.default_window_icon().cloned() {
        let tray = TrayIconBuilder::with_id("companion")
            .icon(icon)
            .tooltip("Companion Lab")
            .menu(&tray_menu)
            .build(app);
        game_session::tray_installed(app, tray.is_ok());
    }
    Ok(())
}

fn store_geometry(window: &tauri::Window, event: &WindowEvent) {
    if !matches!(
        event,
        WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
    ) {
        return;
    }
    let app = window.app_handle().clone();
    let desktop = app.state::<Desktop>();
    if desktop.window.lock().unwrap().mode.mode == Mode::Desktop {
        return;
    }
    if !desktop.geometry_ready.load(Ordering::Acquire) {
        return;
    }
    // Resizing and moving often produce many events before the activity has finished.
    let generation = desktop.geometry_revision.fetch_add(1, Ordering::AcqRel) + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(350)).await;
        if app
            .state::<Desktop>()
            .geometry_revision
            .load(Ordering::Acquire)
            != generation
        {
            return;
        }
        let result = on_ui(&app, |handle| {
            let window = overlay_window(handle)?;
            if matches!(
                handle.state::<Desktop>().window.lock().unwrap().mode.mode,
                Mode::Observe
            ) {
                keep_on_monitor(&window, None);
            }
            let factor = window.scale_factor().map_err(|error| error.to_string())?;
            let position = if platform::wayland() {
                None
            } else {
                window.outer_position().ok()
            };
            let size = window
                .inner_size()
                .map_err(|error| error.to_string())?
                .to_logical::<f64>(factor);
            Ok(Geometry {
                width: size.width,
                height: size.height,
                x: position.map(|p| p.x),
                y: position.map(|p| p.y),
            })
        })
        .await;
        if let Ok(geometry) = result {
            if let Ok(connection) = app.state::<Service>().connection().await {
                let _ = connection
                    .json(
                        Method::PUT,
                        "/api/settings",
                        &[],
                        Some(&json!({"window": geometry})),
                    )
                    .await;
            }
        }
    });
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

async fn start(app: AppHandle) {
    let service = app.state::<Service>();
    let result = service.restart().await;
    if result.is_ok() {
        if let Ok(value) = ipc::get_settings(service).await {
            if let Some(geometry) = value
                .get("window")
                .and_then(|value| serde_json::from_value::<Geometry>(value.clone()).ok())
            {
                let _ = on_ui(&app, move |handle| {
                    let window = overlay_window(handle)?;
                    window
                        .set_size(tauri::LogicalSize::new(geometry.width, geometry.height))
                        .map_err(|error| error.to_string())?;
                    keep_on_monitor(
                        &window,
                        geometry
                            .x
                            .zip(geometry.y)
                            .map(|(x, y)| PhysicalPosition::new(x, y)),
                    );
                    Ok(())
                })
                .await;
            }
            app.state::<Desktop>()
                .geometry_ready
                .store(true, Ordering::Release);
            let configured = value
                .get("shortcut")
                .and_then(Value::as_str)
                .map(str::to_owned);
            apply_shortcut(&app, configured, false).await;
        }
    }
    let _ = app.emit_to("main", SERVICE_EVENT, result.err());
}

pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(target_os = "linux")]
    let can_register_instance = ashpd::zbus::Address::session().is_ok();
    #[cfg(not(target_os = "linux"))]
    let can_register_instance = true;
    if can_register_instance {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let _ = set_mode(app, Mode::Panel, false);
        }));
    }
    if !platform::wayland() {
        builder = builder.plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_from_system(app);
                    }
                })
                .build(),
        );
    }
    let result = builder
        .manage(Service::default())
        .manage(Streams::default())
        .manage(Desktop::default())
        .invoke_handler(tauri::generate_handler![
            ipc::get_characters,
            ipc::get_profiles,
            ipc::update_profile,
            ipc::reset_profile,
            ipc::react_profile,
            ipc::get_persona,
            ipc::save_persona,
            ipc::reset_persona,
            ipc::preview_persona,
            ipc::clear_conversation,
            ipc::reset_relationship,
            ipc::get_companion_state,
            ipc::set_companion_preferences,
            ipc::update_companion_memory,
            ipc::report_companion_scene,
            ipc::report_game_session,
            ipc::game_match_context,
            ipc::report_auto_game,
            ipc::companion_match,
            ipc::preview_companion,
            ipc::get_models,
            ipc::get_model_capability,
            ipc::verify_model_capability,
            ipc::get_settings,
            ipc::update_settings,
            ipc::chat_start,
            ipc::chat_cancel,
            ipc::service_restart,
            desktop_diagnostics,
            set_window_mode,
            publish_overlay,
            utterance::publish_utterance,
            utterance::clear_utterance,
            utterance::present_utterance_anchor,
            utterance::utterance_ready,
            utterance::utterance_painted,
            overlay_snapshot,
            overlay_ready,
            cursor_attention::set_cursor_attention,
            edge_attachment::edge_fixture_available,
            edge_attachment::attach_overlay_edge,
            edge_attachment::present_overlay_edge,
            edge_attachment::detach_overlay_edge,
            move_overlay,
            walk::get_overlay_space,
            walk::begin_overlay_motion,
            walk::present_overlay_frame,
            walk::end_overlay_motion,
            walk::restore_overlay_home,
            walk::walk_overlay_action,
            walk::walk_overlay_menu,
            walk::walk_overlay_profile,
            capture::capture_once,
            capture::capture_sources,
            capture::capture_crop,
            capture::capture_cancel,
            game_session::game_session_status,
            game_session::game_session_sources,
            game_session::game_session_select,
            game_session::game_session_probe,
            game_session::game_session_start,
            game_session::game_session_configure,
            game_session::game_session_pause,
            game_session::game_session_stop,
            game_session::auto::game_auto_catalog,
            game_session::auto::game_auto_authorize,
            game_session::auto::game_auto_start,
            game_session::auto::game_auto_stop,
            game_session::auto::game_auto_configure,
            game_session::auto::game_auto_preview,
            configure_shortcut,
            quit_app
        ])
        .setup(|app| {
            install_menu(app.handle())?;
            // Tauri requires window construction outside synchronous event and IPC handlers on WebView2.
            if let Err(error) = create_overlay(app.handle()) {
                app.state::<Desktop>()
                    .window
                    .lock()
                    .unwrap()
                    .overlay_creation_failed = true;
                eprintln!("Companion Lab: overlay: {error}");
            }
            if let Err(error) = utterance::create(app.handle()) {
                eprintln!("Companion Lab: utterance: {error}");
            }
            main_window(app.handle())?.show()?;
            tauri::async_runtime::spawn(start(app.handle().clone()));
            tauri::async_runtime::spawn(cursor_attention::run(app.handle().clone()));
            tauri::async_runtime::spawn(edge_attachment::run(app.handle().clone()));
            let handle = app.handle().clone();
            let shutdown = app.state::<Desktop>().shutdown.clone();
            tauri::async_runtime::spawn(async move {
                let mut timer = tokio::time::interval(Duration::from_millis(750));
                timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = shutdown.cancelled() => break,
                        _ = timer.tick() => {
                            let _ = on_ui(&handle, |app| {
                                maintain_overlay(app);
                                Ok(())
                            }).await;
                        }
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "overlay" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = set_mode(window.app_handle(), Mode::Panel, false);
                }
                if matches!(event, WindowEvent::Moved(_)) {
                    let app = window.app_handle().clone();
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || utterance::refresh(&handle));
                }
                store_geometry(window, event);
            } else if window.label() == utterance::WINDOW {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    utterance::clear(window.app_handle());
                }
            } else if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        window.app_handle().exit(0);
                    }
                    WindowEvent::Focused(true) => {
                        let app = window.app_handle();
                        let desktop = app.state::<Desktop>();
                        let mode = desktop.window.lock().unwrap().mode.mode;
                        if mode != Mode::Panel && !desktop.capture.is_running() {
                            let _ = set_mode(app, Mode::Panel, false);
                        }
                    }
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!());
    let app = match result {
        Ok(app) => app,
        Err(error) => {
            eprintln!("Companion Lab: {error}");
            return;
        }
    };
    app.run(|handle, event| {
        if let RunEvent::ExitRequested { ref api, code, .. } = event {
            let state = handle.state::<Desktop>();
            if state.ready_to_exit.load(Ordering::Acquire) {
                return;
            }
            api.prevent_exit();
            if state.exiting.swap(true, Ordering::AcqRel) {
                return;
            }
            handle.state::<Streams>().cancel_all();
            utterance::clear(handle);
            state.shutdown.cancel();
            state.capture.invalidate();
            game_session::stop(handle, None);
            #[cfg(target_os = "linux")]
            state.portal_shortcut.lock().unwrap().take();
            let app = handle.clone();
            tauri::async_runtime::spawn(async move {
                if !platform::wayland() {
                    let handle = app.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        handle.global_shortcut().unregister_all()
                    })
                    .await;
                }
                app.state::<Service>().stop().await;
                let desktop = app.state::<Desktop>();
                let _ =
                    tokio::time::timeout(Duration::from_secs(7), desktop.capture.wait_until_idle())
                        .await;
                let _ =
                    tokio::time::timeout(Duration::from_secs(7), game_session::wait_until_idle(&app))
                        .await;
                app.state::<Desktop>()
                    .ready_to_exit
                    .store(true, Ordering::Release);
                app.exit(code.unwrap_or(0));
            });
        }
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            let _ = set_mode(handle, Mode::Panel, false);
        }
    });
}
