use crate::{
    ipc::{self, Streams},
    platform,
    service::Service,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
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
    AppHandle, Emitter, Manager, PhysicalPosition, RunEvent, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tokio_util::sync::CancellationToken;

const MODE_EVENT: &str = "companion://mode";
const OVERLAY_EVENT: &str = "companion://overlay";
const SERVICE_EVENT: &str = "companion://service";

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Panel,
    Observe,
    Hidden,
}

#[derive(Clone, Copy, Default, Serialize)]
struct WindowMode {
    mode: Mode,
    interactive: bool,
}

#[derive(Default)]
struct WindowState {
    mode: WindowMode,
    overlay: Option<Value>,
    transparent: bool,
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
    shortcut: Mutex<ShortcutStatus>,
    shortcut_update: tokio::sync::Mutex<()>,
    capturing: AtomicBool,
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
    capture_available: bool,
    capture_may_save_file: bool,
    capture_detail: String,
    shortcut: Option<String>,
    shortcut_detail: String,
    service_ready: bool,
    service_error: Option<String>,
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
    let initial_transparency = platform::click_through_possible(app);
    let window = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Companion Lab · Компактный режим")
        .inner_size(300.0, 360.0)
        .min_inner_size(180.0, 210.0)
        .max_inner_size(800.0, 950.0)
        .transparent(initial_transparency)
        .decorations(!initial_transparency)
        .shadow(!initial_transparency)
        .focused(false)
        .visible(false)
        .skip_taskbar(initial_transparency)
        .build()?;
    if initial_transparency {
        let _ = window.set_visible_on_all_workspaces(true);
    }
    #[cfg(target_os = "linux")]
    let _ = window.hide_menu();
    app.state::<Desktop>().window.lock().unwrap().transparent = initial_transparency;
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

fn set_mode(app: &AppHandle, mode: Mode, restore: bool) -> Result<WindowMode, String> {
    let state = app.state::<Desktop>();
    if !restore && state.capturing.load(Ordering::Acquire) {
        return Err("Дождись завершения захвата.".into());
    }
    let main = main_window(app)?;
    let mut next = WindowMode {
        mode,
        interactive: false,
    };
    let result = match mode {
        Mode::Panel => {
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.hide();
            }
            main.show()
                .and_then(|_| main.unminimize())
                .and_then(|_| main.set_focus())
        }
        Mode::Observe => {
            let overlay = overlay_window(app)?;
            let transparent = state.window.lock().unwrap().transparent;
            let native = transparent && platform::click_through_possible(app);
            let passthrough = native
                && overlay.set_focusable(false).is_ok()
                && platform::set_click_through(&overlay, true).is_ok();
            next.interactive = !passthrough;
            if !passthrough {
                let _ = platform::set_click_through(&overlay, false);
                let _ = overlay.set_focusable(true);
            }
            let _ = overlay.set_decorations(!passthrough);
            let _ = overlay.set_skip_taskbar(passthrough);
            let _ = overlay.set_always_on_top(passthrough);
            keep_on_monitor(&overlay, None);
            overlay
                .show()
                .and_then(|_| main.show())
                .and_then(|_| main.minimize())
        }
        Mode::Hidden => {
            if let Some(overlay) = app.get_webview_window("overlay") {
                let _ = overlay.hide();
            }
            main.show().and_then(|_| main.minimize())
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
fn overlay_open_panel(app: AppHandle) -> Result<(), String> {
    set_mode(&app, Mode::Panel, false).map(|_| ())
}

#[tauri::command]
fn overlay_drag(app: AppHandle) -> Result<(), String> {
    let mode = app.state::<Desktop>().window.lock().unwrap().mode;
    if mode.mode == Mode::Observe && mode.interactive {
        overlay_window(&app)?
            .start_dragging()
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn snapshot(state: &WindowState) -> Option<Value> {
    let mut view = state.overlay.clone()?;
    view["interactive"] = json!(state.mode.interactive);
    view["mode"] = json!(state.mode.mode);
    Some(view)
}

#[tauri::command]
fn overlay_snapshot(state: State<'_, Desktop>) -> Option<Value> {
    snapshot(&state.window.lock().unwrap())
}

#[tauri::command]
fn publish_overlay(app: AppHandle, state: Value) -> Result<(), String> {
    if !state.is_object() || state.to_string().len() > 8192 {
        return Err("Слишком много данных для компактного окна.".into());
    }
    let desktop = app.state::<Desktop>();
    let view = {
        let mut window = desktop.window.lock().unwrap();
        window.overlay = Some(state);
        snapshot(&window)
    };
    app.emit_to("overlay", OVERLAY_EVENT, view)
        .map_err(|error| error.to_string())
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
    Ok(())
}

#[tauri::command]
async fn desktop_diagnostics(app: AppHandle) -> Diagnostics {
    let desktop = app.state::<Desktop>();
    let (mode, transparent) = {
        let window = desktop.window.lock().unwrap();
        (window.mode, window.transparent)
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
    Diagnostics {
        os: std::env::consts::OS,
        session: platform::session_description(),
        mode: mode.mode,
        click_through: if mode.mode == Mode::Observe {
            !mode.interactive
        } else {
            transparent && platform::click_through_possible_async(&app).await
        },
        capture_available: info.available,
        capture_may_save_file: info.may_save_file,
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

#[derive(Serialize)]
struct Capture {
    data_url: String,
}

#[tauri::command]
async fn capture_once(app: AppHandle, allow_portal_file: Option<bool>) -> Result<Capture, String> {
    let desktop = app.state::<Desktop>();
    if desktop
        .capturing
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("Захват уже выполняется.".into());
    }
    let mut lock = CaptureLock {
        app: app.clone(),
        restore: None,
    };
    let info = platform::capture_info().await;
    if !info.available {
        return Err(info.detail);
    }
    if info.may_save_file && allow_portal_file != Some(true) {
        return Err("Портал может сохранить файл. Подтверди это перед захватом.".into());
    }
    let previous = desktop.window.lock().unwrap().mode.mode;
    lock.restore = Some(previous);
    on_ui(&app, |handle| {
        let _ = handle.emit_to(
            "overlay",
            MODE_EVENT,
            WindowMode {
                mode: Mode::Hidden,
                interactive: false,
            },
        );
        if let Some(overlay) = handle.get_webview_window("overlay") {
            overlay.hide().map_err(|error| error.to_string())?;
        }
        main_window(handle)?
            .hide()
            .map_err(|error| error.to_string())
    })
    .await?;
    tokio::time::sleep(Duration::from_millis(220)).await;
    let result = tokio::select! {
        _ = desktop.shutdown.cancelled() => Err(platform::CANCELLED.into()),
        result = platform::capture_once(&app, info) => result,
    };
    let restore = on_ui(&app, move |handle| set_mode(handle, previous, true)).await;
    if restore.is_ok() {
        lock.restore = None;
    }
    let image = result?;
    restore?;
    Ok(Capture {
        data_url: format!(
            "data:image/{};base64,{}",
            image.format,
            STANDARD.encode(image.bytes)
        ),
    })
}

struct CaptureLock {
    app: AppHandle,
    restore: Option<Mode>,
}

impl Drop for CaptureLock {
    fn drop(&mut self) {
        let app = self.app.clone();
        if let Some(mode) = self.restore {
            if self
                .app
                .run_on_main_thread(move || {
                    let _ = set_mode(&app, mode, true);
                    app.state::<Desktop>()
                        .capturing
                        .store(false, Ordering::Release);
                })
                .is_ok()
            {
                return;
            }
        }
        self.app
            .state::<Desktop>()
            .capturing
            .store(false, Ordering::Release);
    }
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
    let mode = match id {
        "panel" => Mode::Panel,
        "observe" => Mode::Observe,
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
    let hide = command("hide", "Скрыть героиню")?;
    let quit = MenuItem::with_id(app, "quit", "Выйти", true, Some("CmdOrCtrl+Q"))?;
    let tray_menu = Menu::with_items(app, &[&panel, &observe, &hide, &quit])?;
    #[cfg(target_os = "macos")]
    {
        use tauri::menu::{PredefinedMenuItem, Submenu};
        let application = Submenu::with_items(
            app,
            "Companion Lab",
            true,
            &[&panel, &observe, &hide, &quit],
        )?;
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
    app.on_menu_event(|app, event| menu_action(app, event.id().as_ref()));
    if let Some(icon) = app.default_window_icon().cloned() {
        let _ = TrayIconBuilder::with_id("companion")
            .icon(icon)
            .tooltip("Companion Lab")
            .menu(&tray_menu)
            .build(app);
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
            overlay_snapshot,
            overlay_open_panel,
            overlay_drag,
            move_overlay,
            capture_once,
            configure_shortcut,
            quit_app
        ])
        .setup(|app| {
            install_menu(app.handle())?;
            // Tauri requires window construction outside synchronous event and IPC handlers on WebView2.
            create_overlay(app.handle())?;
            main_window(app.handle())?.show()?;
            tauri::async_runtime::spawn(start(app.handle().clone()));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "overlay" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = set_mode(window.app_handle(), Mode::Panel, false);
                }
                store_geometry(window, event);
            } else {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        window.app_handle().exit(0);
                    }
                    WindowEvent::Focused(true) => {
                        let app = window.app_handle();
                        let desktop = app.state::<Desktop>();
                        let mode = desktop.window.lock().unwrap().mode.mode;
                        if mode != Mode::Panel && !desktop.capturing.load(Ordering::Acquire) {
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
            state.shutdown.cancel();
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
