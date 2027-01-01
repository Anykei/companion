//! The main WebView owns the conversation even when its native window is hidden.
//! A request goes to Vue first. Only the matching laid-out surface may be shown.
use super::{Desktop, Mode, game_session, on_ui, overlay_window, set_mode, walk};
use crate::platform;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    #[default]
    Closed,
    Home,
    Actions,
    Compose,
    Read,
    Confirm,
    Crop,
    Settings,
    History,
}

impl Kind {
    pub(super) fn is_open(self) -> bool {
        self != Self::Closed
    }

    pub(super) fn editor(self) -> bool {
        matches!(self, Self::Compose | Self::Confirm)
    }

    fn dimensions(self, requested: Option<f64>) -> (f64, f64) {
        let (width, height) = match self {
            Self::Home => (300., 160.),
            Self::Actions => return (270., 48.),
            Self::Compose => (362., 180.),
            Self::Read => (372., 440.),
            Self::Confirm => (480., 440.),
            Self::Settings | Self::History | Self::Crop => (900., 690.),
            Self::Closed => return (0., 0.),
        };
        (
            width,
            requested
                .filter(|v| v.is_finite())
                .unwrap_or(height)
                .clamp(64., 1100.),
        )
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Surface {
    pub kind: Kind,
    pub revision: u64,
    height: Option<f64>,
}

pub(super) fn question_action(view: &Value) -> (&'static str, &'static str) {
    if view["question_busy"] == true {
        ("stop", "Остановить")
    } else if view["question_retry"] == true {
        ("compose", "Повторить")
    } else {
        ("compose", "Спросить")
    }
}

pub(super) fn request(app: &AppHandle, kind: &str) {
    let desktop = app.state::<Desktop>();
    if desktop.shutdown.is_cancelled() {
        return;
    }
    if kind != "closed" && kind != "stop" {
        if desktop.capture.is_running() {
            return;
        }
        let hidden = desktop.window.lock().unwrap().mode.mode == Mode::Hidden;
        if hidden && set_mode(app, Mode::Desktop).is_err() {
            return;
        }
    }
    let _ = app.emit_to("main", "companion://surface", json!({ "kind": kind }));
}

pub(super) fn dismiss(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let mode = desktop.window.lock().unwrap().mode.mode;
    request(
        app,
        if mode == Mode::Panel {
            "home"
        } else {
            "closed"
        },
    );
}

pub(super) fn reopen(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let mode = desktop.window.lock().unwrap().mode.mode;
    match mode {
        Mode::Hidden => {
            let _ = set_mode(app, Mode::Desktop);
        }
        Mode::Panel => request(app, "home"),
        Mode::Observe | Mode::Desktop => {}
    }
}

pub(super) fn recovery_available(app: &AppHandle) -> bool {
    cfg!(target_os = "macos")
        || app.tray_by_id("companion").is_some()
        || app
            .state::<Desktop>()
            .shortcut
            .lock()
            .unwrap()
            .assigned
            .is_some()
}

pub(super) fn hide(main: &WebviewWindow) -> tauri::Result<()> {
    main.hide()?;
    // A previous passive Win32 show bypassed Tao's visibility flag.
    #[cfg(windows)]
    if main.is_visible()? {
        use windows::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};
        let _ = unsafe { ShowWindow(main.hwnd()?, SW_HIDE) };
    }
    Ok(())
}

pub(super) fn show_passive(main: &WebviewWindow) -> tauri::Result<()> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{SW_SHOWNOACTIVATE, ShowWindow};
        let _ = unsafe { ShowWindow(main.hwnd()?, SW_SHOWNOACTIVATE) };
        Ok(())
    }
    #[cfg(not(windows))]
    {
        main.set_focusable(false)?;
        let result = main.show();
        main.set_focusable(true)?;
        result
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Rect {
    x: i64,
    y: i64,
    w: i64,
    h: i64,
}

impl Rect {
    fn new(pos: PhysicalPosition<i32>, size: PhysicalSize<u32>) -> Self {
        Self {
            x: pos.x.into(),
            y: pos.y.into(),
            w: size.width.into(),
            h: size.height.into(),
        }
    }

    fn visible(window: &WebviewWindow) -> Option<Self> {
        window.is_visible().ok()?.then_some(Self::new(
            window.outer_position().ok()?,
            window.outer_size().ok()?,
        ))
    }

    fn overlaps(self, other: Self) -> bool {
        self.x < other.x + other.w
            && other.x < self.x + self.w
            && self.y < other.y + other.h
            && other.y < self.y + self.h
    }
}

// Keep the full transparent gap outside both input regions. The mask comes
// from the last native frame, so the strip tracks the feet at each scale.
fn action_placement(work: Rect, dpi: f64, body: Rect, avoid: &[Rect]) -> Option<Rect> {
    let (width, height) = Kind::Actions.dimensions(None);
    let w = (width * dpi).round() as i64;
    let h = (height * dpi).round() as i64;
    let gap = (8. * dpi).ceil() as i64;
    if w > work.w || h > work.h || w < 1 || h < 1 {
        return None;
    }
    let center = body.x + (body.w - w) / 2;
    let bottom = body.y + body.h;
    let mid = body.y + (body.h - h) / 2;
    let left = body.x - w - gap;
    let right = body.x + body.w + gap;
    [
        (center, bottom + gap),
        (left, bottom - h),
        (right, bottom - h),
        (left, mid),
        (right, mid),
        (center, body.y - h - gap),
    ]
    .into_iter()
    .map(|(x, y)| Rect {
        x: x.clamp(work.x, work.x + work.w - w),
        y: y.clamp(work.y, work.y + work.h - h),
        w,
        h,
    })
    .find(|r| {
        (r.y >= bottom + gap || r.y + r.h <= body.y - gap || r.x >= right || r.x <= left)
            && avoid.iter().all(|other| !r.overlaps(*other))
    })
}

fn action_bounds(app: &AppHandle) -> Option<Rect> {
    if !cfg!(windows) || !walk::input_available() {
        return None;
    }
    let desktop = app.state::<Desktop>();
    if desktop.shutdown.is_cancelled() || desktop.capture.is_running() {
        return None;
    }
    let overlay = overlay_window(app).ok()?;
    let avatar = Rect::visible(&overlay)?;
    let monitor = overlay.current_monitor().ok()??;
    let dpi = monitor.scale_factor();
    let area = monitor.work_area();
    let work = Rect::new(area.position, area.size);
    let (bounds, obstacles) = {
        let state = desktop.window.lock().unwrap();
        if state.mode.mode != Mode::Desktop
            || !state.mode.interactive
            || state.input_locked
            || state.walk.dragging()
            || !matches!(state.surface.kind, Kind::Closed | Kind::Actions)
        {
            return None;
        }
        (
            state.walk.input_bounds()?,
            walk::exclusions(state.overlay.as_ref()?, &walk::monitor_id(&monitor)),
        )
    };
    let physical = |origin: Rect, [x, y, w, h]: [f64; 4]| Rect {
        x: origin.x + (x * dpi).floor() as i64,
        y: origin.y + (y * dpi).floor() as i64,
        w: ((x + w) * dpi).ceil() as i64 - (x * dpi).floor() as i64,
        h: ((y + h) * dpi).ceil() as i64 - (y * dpi).floor() as i64,
    };
    let mut avoid: Vec<_> = obstacles.into_iter().map(|r| physical(work, r)).collect();
    if let Some(bubble) = app
        .get_webview_window(super::utterance::WINDOW)
        .as_ref()
        .and_then(Rect::visible)
    {
        avoid.push(bubble);
    }
    let cursor = overlay.cursor_position().ok()?;
    avoid.push(Rect {
        x: cursor.x.floor() as i64,
        y: cursor.y.floor() as i64,
        w: 1,
        h: 1,
    });
    action_placement(work, dpi, physical(avatar, bounds), &avoid)
}

pub(super) fn can_show_actions(app: &AppHandle) -> bool {
    action_bounds(app).is_some()
}

pub(super) fn clear_actions(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let current = desktop.window.lock().unwrap().surface.kind;
    if current == Kind::Actions {
        if let Some(main) = app.get_webview_window("main") {
            let _ = hide(&main);
        }
        let _ = app.emit_to(
            "main",
            "companion://surface",
            json!({"kind":"hide_actions"}),
        );
    }
}

// Keep the rectangular HWND from intercepting input in the corners. The
// antialiased CSS contour is inset so this binary region does not cut it off.
#[cfg(windows)]
fn action_region(main: &WebviewWindow, rect: Option<Rect>) -> Result<(), String> {
    use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, DeleteObject, HGDIOBJ, SetWindowRgn};
    use windows::Win32::UI::WindowsAndMessaging::{
        HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos,
    };
    let handle = main.hwnd().map_err(|error| error.to_string())?;
    let shape = if let Some(rect) = rect {
        let (w, h) = (rect.w as i32, rect.h as i32);
        let region = unsafe { CreateRoundRectRgn(0, 0, w + 1, h + 1, h, h) };
        if region.0.is_null() {
            return Err("Не удалось создать область кнопок.".into());
        }
        Some(region)
    } else {
        None
    };
    // On success Windows owns the region and releases it on replacement.
    if unsafe { SetWindowRgn(handle, shape, true) } == 0 {
        if let Some(region) = shape {
            let _ = unsafe { DeleteObject(HGDIOBJ(region.0)) };
        }
        return Err("Не удалось применить область кнопок.".into());
    }
    let order = if rect.is_some() { HWND_TOPMOST } else { HWND_NOTOPMOST };
    unsafe { SetWindowPos(handle, Some(order), 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE) }
        .map_err(|error| error.to_string())
}

// Use physical coordinates throughout. The whole overlay is conservatively excluded,
// including the face, hair and transparent bounds. No avatar moves to make room.
fn placement(
    work: Rect,
    dpi: f64,
    size: (f64, f64),
    avatar: Option<Rect>,
    exclusions: &[Rect],
) -> Rect {
    let gap = (8. * dpi).round() as i64;
    let w = ((size.0 * dpi).round() as i64).clamp(1, work.w.max(1));
    let h = ((size.1 * dpi).round() as i64).clamp(1, work.h.max(1));
    let fit = |x: i64, y: i64| Rect {
        x: x.clamp(work.x, work.x + (work.w - w).max(0)),
        y: y.clamp(work.y, work.y + (work.h - h).max(0)),
        w,
        h,
    };
    let center = fit(work.x + (work.w - w) / 2, work.y + (work.h - h) / 2);
    let Some(a) = avatar else { return center };
    let x = a.x + (a.w - w) / 2;
    let y = a.y + (a.h - h) / 2;
    [
        fit(a.x - w - gap, y),
        fit(a.x + a.w + gap, y),
        fit(x, a.y - h - gap),
        fit(x, a.y + a.h + gap),
        fit(work.x, work.y),
        fit(work.x + work.w - w, work.y),
        fit(work.x, work.y + work.h - h),
        fit(work.x + work.w - w, work.y + work.h - h),
    ]
    .into_iter()
    .find(|r| !r.overlaps(a) && !exclusions.iter().any(|b| r.overlaps(*b)))
    .unwrap_or(center)
}

pub(super) fn layout(
    app: &AppHandle,
    main: &WebviewWindow,
    surface: Surface,
) -> Result<(), String> {
    if surface.kind == Kind::Actions {
        let rect = action_bounds(app).ok_or("Нет места для кнопок у героини.")?;
        main.set_position(PhysicalPosition::new(rect.x as i32, rect.y as i32))
            .map_err(|e| e.to_string())?;
        main.set_size(PhysicalSize::new(rect.w as u32, rect.h as u32))
            .map_err(|e| e.to_string())?;
        #[cfg(windows)]
        action_region(main, Some(rect))?;
        return Ok(());
    }
    let overlay = overlay_window(app).ok();
    let avatar = overlay.as_ref().and_then(Rect::visible);
    let monitor = overlay
        .as_ref()
        .filter(|_| avatar.is_some())
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| main.current_monitor().ok().flatten())
        .or_else(|| main.primary_monitor().ok().flatten());
    let size = surface.kind.dimensions(surface.height);
    if let Some(monitor) = monitor {
        let area = monitor.work_area();
        let work = Rect::new(area.position, area.size);
        let dpi = monitor.scale_factor();
        let mut exclusions = Vec::new();
        if let Some(bubble) = app
            .get_webview_window(super::utterance::WINDOW)
            .as_ref()
            .and_then(Rect::visible)
        {
            exclusions.push(bubble);
        }
        let desktop = app.state::<Desktop>();
        if let Some(style) = desktop.window.lock().unwrap().overlay.as_ref() {
            for [x, y, w, h] in walk::exclusions(style, &walk::monitor_id(&monitor)) {
                exclusions.push(Rect {
                    x: work.x + (x * dpi).floor() as i64,
                    y: work.y + (y * dpi).floor() as i64,
                    w: (w * dpi).ceil() as i64,
                    h: (h * dpi).ceil() as i64,
                });
            }
        }
        let rect = placement(work, dpi, size, avatar, &exclusions);
        if !platform::wayland() {
            main.set_position(PhysicalPosition::new(rect.x as i32, rect.y as i32))
                .map_err(|e| e.to_string())?;
        }
        main.set_size(PhysicalSize::new(rect.w as u32, rect.h as u32))
            .map_err(|e| e.to_string())?;
    } else {
        main.set_size(tauri::LogicalSize::new(size.0, size.1))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub(super) fn desktop_surface(
    window: WebviewWindow,
    kind: Kind,
    revision: u64,
    height: Option<f64>,
    activate: Option<bool>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Недоступное окно.".into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let surface = Surface {
        kind,
        revision,
        height,
    };
    let (old, seated) = {
        let mut state = desktop.window.lock().unwrap();
        if revision <= state.surface.revision || state.mode.mode == Mode::Hidden && kind.is_open() {
            return Ok(());
        }
        if kind == Kind::Actions && !matches!(state.surface.kind, Kind::Closed | Kind::Actions) {
            return Ok(());
        }
        (std::mem::replace(&mut state.surface, surface), state.edge.is_some())
    };
    if old.revision == 0 && kind == Kind::Closed {
        tauri::async_runtime::spawn(startup(app.clone()));
    }
    if old.kind == Kind::Settings && kind != Kind::Settings {
        game_session::discard_configuration(app);
    }
    if old.kind.editor() && !kind.editor() && kind != Kind::Crop {
        desktop.capture.invalidate();
    }
    #[cfg(windows)]
    if old.kind == Kind::Actions && kind != Kind::Actions {
        // A click can already have focused the button. Hiding on the way to
        // the editor would fire blur on the same WebView and dismiss it.
        if kind == Kind::Closed {
            hide(&window).map_err(|e| e.to_string())?;
        }
        action_region(&window, None)?;
    }
    if !kind.is_open() {
        return hide(&window).map_err(|e| e.to_string());
    }
    if matches!(old.kind, Kind::Closed | Kind::Actions) && (kind != Kind::Actions || !seated) {
        walk::suspend_initiative(app, kind == Kind::Actions);
    }
    if kind == Kind::Actions {
        // Never allow an activate argument to elevate a passive hover request.
        let result = layout(app, &window, surface)
            .and_then(|_| show_passive(&window).map_err(|e| e.to_string()));
        if result.is_err() {
            let _ = hide(&window);
            let _ = app.emit_to(
                "main",
                "companion://surface",
                json!({"kind":"hide_actions"}),
            );
        }
        return result;
    }
    if desktop.capture.is_running() {
        return Ok(());
    }
    layout(app, &window, surface)?;
    if activate == Some(true) {
        window
            .show()
            .and_then(|_| window.unminimize())
            .and_then(|_| window.set_focus())
    } else if !window.is_visible().unwrap_or(false) {
        show_passive(&window)
    } else {
        Ok(())
    }
    .map_err(|e| e.to_string())
}

// Called once by the first closed-layout acknowledgement, after Vue installed its listeners.
async fn startup(app: AppHandle) {
    for _ in 0..160 {
        let desktop = app.state::<Desktop>();
        {
            let state = desktop.window.lock().unwrap();
            if state.surface.kind.is_open()
                || state.mode.mode != Mode::Panel
                || desktop.shutdown.is_cancelled()
            {
                return;
            }
            if state.overlay_creation_failed || state.overlay_ready && state.overlay.is_some() {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let result = on_ui(&app, |handle| {
        let desktop = handle.state::<Desktop>();
        let target = {
            let state = desktop.window.lock().unwrap();
            if state.surface.kind.is_open()
                || state.mode.mode != Mode::Panel
                || desktop.shutdown.is_cancelled()
            {
                return Ok(());
            }
            if state.overlay.is_some() {
                Mode::Desktop
            } else {
                Mode::Panel
            }
        };
        if set_mode(handle, target).is_err() {
            set_mode(handle, Mode::Panel)?;
        }
        Ok(())
    })
    .await;
    if result.is_err() {
        return;
    }
    // A ready page can still fail to publish a usable silhouette.
    tokio::time::sleep(Duration::from_secs(8)).await;
    let _ = on_ui(&app, |handle| {
        let desktop = handle.state::<Desktop>();
        let fallback = {
            let state = desktop.window.lock().unwrap();
            state.mode.mode == Mode::Desktop
                && !state.input_locked
                && !state.walk.mask_ready()
                && !state.surface.kind.is_open()
        };
        if fallback && !desktop.shutdown.is_cancelled() && !desktop.capture.is_running() {
            set_mode(handle, Mode::Panel)?;
        }
        Ok(())
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actions_fit_below_the_visible_feet_at_two_scales() {
        let work = Rect {
            x: -1600,
            y: -50,
            w: 1600,
            h: 1040,
        };
        let body = Rect {
            x: -1080,
            y: 310,
            w: 180,
            h: 410,
        };
        for (dpi, w, h, gap) in [(1., 270, 48, 8), (1.5, 405, 72, 12)] {
            let strip = action_placement(work, dpi, body, &[]).unwrap();
            assert_eq!((strip.w, strip.h), (w, h));
            assert_eq!(strip.y, body.y + body.h + gap);
            assert!((strip.x * 2 + w - (body.x * 2 + body.w)).abs() <= 1);
        }
        assert_eq!(Kind::Actions.dimensions(Some(700.)), (270., 48.));
    }

    #[test]
    fn actions_avoid_obstacles_cursor_and_the_silhouette_or_fall_back() {
        let work = Rect {
            x: 0,
            y: 0,
            w: 900,
            h: 600,
        };
        let body = Rect {
            x: 640,
            y: 100,
            w: 205,
            h: 390,
        };
        let cursor = Rect {
            x: 711,
            y: 503,
            w: 1,
            h: 1,
        };
        let side = action_placement(work, 1., body, &[cursor]).unwrap();
        assert!(side.x + side.w < body.x && !side.overlaps(cursor));
        let lower = Rect { y: 202, ..body };
        let side = action_placement(work, 1., lower, &[]).unwrap();
        assert!(side.x + side.w < lower.x);
        let blocked = Rect {
            x: 0,
            y: 230,
            w: 638,
            h: 370,
        };
        let above = action_placement(work, 1., lower, &[blocked]).unwrap();
        assert!(above.y + above.h < lower.y);
        assert_eq!(action_placement(work, 1., work, &[]), None);
        assert_eq!(action_placement(work, 1., body, &[work]), None);
    }

    #[test]
    fn question_menu_never_offers_a_second_send_during_generation() {
        assert_eq!(question_action(&json!({})), ("compose", "Спросить"));
        assert_eq!(
            question_action(&json!({"question_retry":true})),
            ("compose", "Повторить")
        );
        assert_eq!(
            question_action(&json!({"question_retry":true,"question_busy":true})),
            ("stop", "Остановить")
        );
    }

    #[test]
    fn side_selection_uses_work_area_negative_origins_and_dpi() {
        let work = Rect {
            x: -1920,
            y: -30,
            w: 1920,
            h: 1040,
        };
        let avatar = Rect {
            x: -1920,
            y: 440,
            w: 450,
            h: 540,
        };
        let bubble = Rect {
            x: -1420,
            y: 520,
            w: 400,
            h: 141,
        };
        let field = placement(
            work,
            1.5,
            Kind::Compose.dimensions(None),
            Some(avatar),
            &[bubble],
        );
        assert_eq!(field.w, 543);
        assert!(field.x >= work.x && field.x + field.w <= 0);
        assert!(field.y >= work.y && field.y + field.h <= work.y + work.h);
        assert!(!field.overlaps(avatar) && !field.overlaps(bubble));
        let tiny = Rect {
            x: 8,
            y: 9,
            w: 280,
            h: 110,
        };
        assert_eq!(
            placement(tiny, 2., Kind::Read.dimensions(None), Some(tiny), &[]),
            tiny
        );
    }
}
