use super::{FixtureEdge, Point, WindowIdentity};
use std::mem::size_of;
use tauri::WebviewWindow;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::{
            Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
            Gdi::{MONITOR_DEFAULTTONULL, MonitorFromWindow},
        },
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                EnumWindows, GA_ROOT, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetAncestor,
                GetForegroundWindow, GetPropW, GetWindow, GetWindowLongPtrW,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, WS_CAPTION,
                WS_CHILD, WS_EX_DLGMODALFRAME, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
                WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP,
                WS_SYSMENU,
            },
        },
    },
    core::{BOOL, w},
};

const FIXTURE_ENV: &str = "COMPANION_EDGE_FIXTURE";

fn fixture() -> Option<(u32, HWND, usize)> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let value = std::env::var(FIXTURE_ENV).ok()?;
    let mut parts = value.split(':');
    let pid = parts.next()?.parse::<u32>().ok()?;
    let handle = parts.next()?.parse::<usize>().ok()?;
    let token = parts.next()?.parse::<usize>().ok()?;
    (parts.next().is_none() && pid != 0 && pid != std::process::id() && handle != 0 && token != 0)
        .then_some((pid, HWND(handle as *mut _), token))
}

pub(super) fn available() -> bool {
    std::env::var_os(FIXTURE_ENV).is_none() || fixture().is_some()
}

fn bounds(hwnd: HWND) -> Option<RECT> {
    let mut area = RECT::default();
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
        .ok()?;
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut area as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        )
        .ok()?;
    }
    (cloaked == 0 && area.left < area.right && area.top < area.bottom).then_some(area)
}

struct Occlusion {
    target: HWND,
    overlay: HWND,
    segment: RECT,
    target_seen: bool,
    occluded: bool,
}

unsafe extern "system" fn visible_top(hwnd: HWND, data: LPARAM) -> BOOL {
    let state = unsafe { &mut *(data.0 as *mut Occlusion) };
    if hwnd == state.target {
        state.target_seen = true;
        return false.into();
    }
    if hwnd != state.overlay
        && unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }
        && bounds(hwnd).is_some_and(|area| {
            let segment = &state.segment;
            area.left < segment.right
                && area.right > segment.left
                && area.top < segment.bottom
                && area.bottom > segment.top
        })
    {
        state.occluded = true;
        return false.into();
    }
    true.into()
}

fn identity(target: HWND) -> Option<WindowIdentity> {
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(target, Some(&mut pid)) };
    (thread != 0 && pid != 0 && pid != std::process::id()).then_some(WindowIdentity {
        handle: target.0 as usize,
        pid,
        thread,
    })
}

fn ordinary(target: HWND) -> Option<WindowIdentity> {
    let owner = identity(target)?;
    let style = unsafe { GetWindowLongPtrW(target, GWL_STYLE) } as u32;
    let ex_style = unsafe { GetWindowLongPtrW(target, GWL_EXSTYLE) } as u32;
    let decorated = WS_CAPTION.0 | WS_SYSMENU.0 | WS_MINIMIZEBOX.0 | WS_MAXIMIZEBOX.0;
    let floating = WS_EX_TOOLWINDOW.0
        | WS_EX_NOACTIVATE.0
        | WS_EX_TOPMOST.0
        | WS_EX_LAYERED.0
        | WS_EX_TRANSPARENT.0
        | WS_EX_DLGMODALFRAME.0;
    if style & decorated != decorated
        || style & (WS_CHILD.0 | WS_POPUP.0) != 0
        || ex_style & floating != 0
        || unsafe { GetWindow(target, GW_OWNER) }.is_ok()
    {
        return None;
    }
    Some(owner)
}

fn marked(target: HWND, expected_pid: u32, token: usize) -> bool {
    identity(target).is_some_and(|owner| owner.pid == expected_pid)
        && unsafe { GetPropW(target, w!("CompanionLab.EdgeFixture")) }.0 as usize == token
}

fn probe(
    window: &WebviewWindow,
    target: HWND,
    token: usize,
    identity: Option<WindowIdentity>,
) -> Option<FixtureEdge> {
    let overlay = HWND(window.hwnd().ok()?.0);
    if !unsafe { IsWindowVisible(target).as_bool() }
        || unsafe { IsIconic(target).as_bool() || IsZoomed(target).as_bool() }
        || unsafe { GetAncestor(target, GA_ROOT) } != target
    {
        return None;
    }
    let native_display = unsafe { MonitorFromWindow(overlay, MONITOR_DEFAULTTONULL) };
    let target_display = unsafe { MonitorFromWindow(target, MONITOR_DEFAULTTONULL) };
    let dpi = unsafe { GetDpiForWindow(target) };
    let scale = f64::from(dpi) / 96.0;
    if native_display.0.is_null()
        || native_display != target_display
        || dpi == 0
        || dpi != unsafe { GetDpiForWindow(overlay) }
    {
        return None;
    }
    let work = window.current_monitor().ok().flatten()?.work_area().clone();
    let area = bounds(target)?;
    let width = i32::try_from(work.size.width).ok()?;
    let height = i32::try_from(work.size.height).ok()?;
    if area.left < work.position.x
        || area.right > work.position.x.checked_add(width)?
        || area.top < work.position.y
        || area.bottom > work.position.y.checked_add(height)?
        || (area.left == work.position.x && area.right == work.position.x.checked_add(width)?)
    {
        return None;
    }
    // Keep the seat away from the icon, caption controls and both resize corners.
    let padding = ((if identity.is_some() { 160.0 } else { 112.0 }) * scale).ceil() as i32;
    let clearance = (32.0 * scale).ceil() as i32;
    let segment = RECT {
        left: area.left.checked_add(padding)?,
        right: area.right.checked_sub(padding)?,
        top: area.top.checked_sub(clearance)?,
        bottom: area.top.checked_add(clearance)?,
    };
    if segment.left >= segment.right
        || segment.top < work.position.y
        || segment.bottom >= area.bottom
    {
        return None;
    }
    let mut state = Occlusion {
        target,
        overlay,
        segment,
        target_seen: false,
        occluded: false,
    };
    let _ = unsafe {
        EnumWindows(
            Some(visible_top),
            LPARAM((&mut state as *mut Occlusion) as isize),
        )
    };
    if !state.target_seen || state.occluded {
        return None;
    }
    let logical = |x: i32, y: i32| Point {
        x: f64::from(x - work.position.x) / scale,
        y: f64::from(y - work.position.y) / scale,
    };
    let left = logical(segment.left, area.top);
    Some(FixtureEdge {
        token,
        identity,
        left: left.x,
        right: logical(segment.right, area.top).x,
        top: left.y,
    })
}

pub(super) fn select(window: &WebviewWindow, contact: Point) -> Option<FixtureEdge> {
    if !crate::platform::input_desktop() || !contact.y.is_finite() {
        return None;
    }
    let edge = if std::env::var_os(FIXTURE_ENV).is_some() {
        let (pid, target, token) = fixture()?;
        if !marked(target, pid, token) {
            return None;
        }
        let edge = probe(window, target, token, None)?;
        marked(target, pid, token).then_some(edge)?
    } else {
        let target = unsafe { GetForegroundWindow() };
        let owner = ordinary(target)?;
        let edge = probe(window, target, owner.handle, Some(owner))?;
        (unsafe { GetForegroundWindow() } == target && ordinary(target) == Some(owner))
            .then_some(edge)?
    };
    edge.safe_at(contact.x).then_some(edge)
}

pub(super) fn follow(
    window: &WebviewWindow,
    target: FixtureEdge,
    contact: Point,
) -> Option<FixtureEdge> {
    if !crate::platform::input_desktop() || !target.safe_at(contact.x) || !contact.y.is_finite() {
        return None;
    }
    let edge = if let Some(owner) = target.identity {
        let hwnd = HWND(owner.handle as *mut _);
        if unsafe { GetForegroundWindow() } != hwnd || ordinary(hwnd) != Some(owner) {
            return None;
        }
        let edge = probe(window, hwnd, owner.handle, Some(owner))?;
        (unsafe { GetForegroundWindow() } == hwnd && ordinary(hwnd) == Some(owner))
            .then_some(edge)?
    } else {
        let (pid, hwnd, token) = fixture()?;
        if token != target.token || !marked(hwnd, pid, token) {
            return None;
        }
        let edge = probe(window, hwnd, token, None)?;
        marked(hwnd, pid, token).then_some(edge)?
    };
    edge.safe_at(edge.left + (contact.x - target.left))
        .then_some(edge)
}
