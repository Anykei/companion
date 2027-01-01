use super::{FixtureEdge, Point};
use std::mem::size_of;
use tauri::WebviewWindow;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        Graphics::{
            Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
            Gdi::{MONITOR_DEFAULTTONULL, MonitorFromWindow},
        },
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::{
            EnumWindows, GA_ROOT, GetAncestor, GetPropW, GetWindowThreadProcessId,
            IsIconic, IsWindowVisible, IsZoomed,
        }},
    },
    core::{BOOL, w},
};

const FIXTURE_ENV: &str = "COMPANION_EDGE_FIXTURE";

fn fixture() -> Option<(u32, HWND, usize)> {
    let value = std::env::var(FIXTURE_ENV).ok()?;
    let mut parts = value.split(':');
    let pid = parts.next()?.parse::<u32>().ok()?;
    let handle = parts.next()?.parse::<usize>().ok()?;
    let token = parts.next()?.parse::<usize>().ok()?;
    (parts.next().is_none() && pid != 0 && pid != std::process::id() && handle != 0 && token != 0)
        .then_some((pid, HWND(handle as *mut _), token))
}

pub(super) fn available() -> bool {
    fixture().is_some()
}

fn bounds(hwnd: HWND) -> Option<RECT> {
    let mut area = RECT::default();
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), size_of::<u32>() as u32).ok()?;
        DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, (&mut area as *mut RECT).cast(), size_of::<RECT>() as u32).ok()?;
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
    if hwnd != state.overlay && unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() }
        && bounds(hwnd).is_some_and(|area| {
            let segment = &state.segment;
            area.left < segment.right && area.right > segment.left && area.top < segment.bottom && area.bottom > segment.top
        })
    {
        state.occluded = true;
        return false.into();
    }
    true.into()
}

pub(super) fn probe(window: &WebviewWindow) -> Option<FixtureEdge> {
    if !crate::platform::input_desktop() {
        return None;
    }
    let (expected_pid, target, token) = fixture()?;
    let overlay = HWND(window.hwnd().ok()?.0);
    let mut actual_pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(target, Some(&mut actual_pid)) };
    if thread == 0 || actual_pid != expected_pid || !unsafe { IsWindowVisible(target).as_bool() }
        || unsafe { IsIconic(target).as_bool() || IsZoomed(target).as_bool() }
        || unsafe { GetAncestor(target, GA_ROOT) } != target
        || unsafe { GetPropW(target, w!("CompanionLab.EdgeFixture")) }.0 as usize != token
    {
        return None;
    }
    let native_display = unsafe { MonitorFromWindow(overlay, MONITOR_DEFAULTTONULL) };
    let target_display = unsafe { MonitorFromWindow(target, MONITOR_DEFAULTTONULL) };
    let dpi = unsafe { GetDpiForWindow(target) };
    let scale = f64::from(dpi) / 96.0;
    if native_display.0.is_null() || native_display != target_display || dpi == 0
        || dpi != unsafe { GetDpiForWindow(overlay) }
    {
        return None;
    }
    let work = window.current_monitor().ok().flatten()?.work_area().clone();
    let area = bounds(target)?;
    let width = i32::try_from(work.size.width).ok()?;
    let height = i32::try_from(work.size.height).ok()?;
    if area.left < work.position.x || area.right > work.position.x.checked_add(width)?
        || area.top < work.position.y || area.bottom > work.position.y.checked_add(height)?
        || (area.left == work.position.x && area.right == work.position.x.checked_add(width)?)
    {
        return None;
    }
    // The test fixture explicitly reserves the central strip. Close and utility controls are outside it.
    let padding = (112.0 * scale).ceil() as i32;
    let clearance = (32.0 * scale).ceil() as i32;
    let segment = RECT { left: area.left.checked_add(padding)?, right: area.right.checked_sub(padding)?,
        top: area.top.checked_sub(clearance)?, bottom: area.top.checked_add(clearance)? };
    if segment.left >= segment.right || segment.top < work.position.y || segment.bottom >= area.bottom {
        return None;
    }
    let mut state = Occlusion { target, overlay, segment, target_seen: false, occluded: false };
    let _ = unsafe { EnumWindows(Some(visible_top), LPARAM((&mut state as *mut Occlusion) as isize)) };
    if !state.target_seen || state.occluded {
        return None;
    }
    let logical = |x: i32, y: i32| Point {
        x: f64::from(x - work.position.x) / scale,
        y: f64::from(y - work.position.y) / scale,
    };
    let left = logical(segment.left, area.top);
    Some(FixtureEdge { token, left: left.x, right: logical(segment.right, area.top).x, top: left.y })
}
