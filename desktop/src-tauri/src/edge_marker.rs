use super::edge_attachment::Point;
use tauri::WebviewWindow;

#[derive(Default)]
pub(super) struct Marker {
    #[cfg(windows)]
    generation: std::sync::Arc<std::sync::atomic::AtomicU64>,
}

impl Marker {
    pub(super) fn show(&self, window: &WebviewWindow, point: Point) {
        #[cfg(windows)]
        native::schedule(&self.generation, window, Some(point));
        #[cfg(not(windows))]
        let _ = (window, point);
    }

    pub(super) fn hide(&self, window: &WebviewWindow) {
        #[cfg(windows)]
        native::schedule(&self.generation, window, None);
        #[cfg(not(windows))]
        let _ = window;
    }
}

#[cfg(windows)]
pub(super) use native::is_marker;

#[cfg(windows)]
mod native {
    use super::*;
    use std::sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    };
    use windows::{
        Win32::{
            Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
            Graphics::Gdi::{
                BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, GetStockObject,
                NULL_PEN, PAINTSTRUCT, RoundRect, SelectObject,
            },
            System::LibraryLoader::GetModuleHandleW,
            UI::WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, GetClientRect, HTTRANSPARENT,
                HWND_TOPMOST, IsWindow, LWA_COLORKEY, MA_NOACTIVATE, RegisterClassW, SW_HIDE,
                SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_SHOWWINDOW, SetLayeredWindowAttributes,
                SetWindowPos, ShowWindow, WM_MOUSEACTIVATE, WM_NCDESTROY, WM_NCHITTEST, WM_PAINT,
                WNDCLASSW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
                WS_EX_TRANSPARENT, WS_POPUP,
            },
        },
        core::{PCWSTR, w},
    };

    const CLASS: PCWSTR = w!("CompanionLab.EdgeMarker");
    const COLOR_KEY: COLORREF = COLORREF(0);
    static HANDLE: AtomicUsize = AtomicUsize::new(0);
    static REGISTERED: OnceLock<bool> = OnceLock::new();

    pub(in super::super) fn is_marker(hwnd: HWND) -> bool {
        !hwnd.0.is_null() && HANDLE.load(Ordering::Acquire) == hwnd.0 as usize
    }

    fn marker() -> Option<HWND> {
        let hwnd = HWND(HANDLE.load(Ordering::Acquire) as _);
        (!hwnd.0.is_null() && unsafe { IsWindow(Some(hwnd)).as_bool() }).then_some(hwnd)
    }

    pub(super) fn schedule(
        generation: &Arc<AtomicU64>,
        window: &WebviewWindow,
        point: Option<Point>,
    ) {
        let sequence = generation.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
        let generation = generation.clone();
        let handle = window.clone();
        let _ = window.run_on_main_thread(move || {
            if generation.load(Ordering::Acquire) != sequence {
                return;
            }
            if point.is_none_or(|point| !show(&handle, point)) {
                if let Some(hwnd) = marker() {
                    let _ = unsafe { ShowWindow(hwnd, SW_HIDE) };
                }
            }
        });
    }

    fn create(owner: HWND) -> Option<HWND> {
        let instance = HINSTANCE(unsafe { GetModuleHandleW(PCWSTR::null()) }.ok()?.0);
        if !REGISTERED.get_or_init(|| {
            let class = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: CLASS,
                ..Default::default()
            };
            (unsafe { RegisterClassW(&class) }) != 0
        }) {
            return None;
        }
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_LAYERED
                    | WS_EX_NOACTIVATE
                    | WS_EX_TOOLWINDOW
                    | WS_EX_TOPMOST
                    | WS_EX_TRANSPARENT,
                CLASS,
                w!(""),
                WS_POPUP,
                0,
                0,
                0,
                0,
                Some(owner),
                None,
                Some(instance),
                None,
            )
        }
        .ok()?;
        if unsafe { SetLayeredWindowAttributes(hwnd, COLOR_KEY, 0, LWA_COLORKEY) }.is_err() {
            let _ = unsafe { DestroyWindow(hwnd) };
            return None;
        }
        HANDLE.store(hwnd.0 as usize, Ordering::Release);
        Some(hwnd)
    }

    fn show(window: &WebviewWindow, point: Point) -> bool {
        if !window.is_visible().unwrap_or(false) || !point.x.is_finite() || !point.y.is_finite() {
            return false;
        }
        let Some(monitor) = window.current_monitor().ok().flatten() else {
            return false;
        };
        let scale = monitor.scale_factor();
        if !(0.5..=8.0).contains(&scale) {
            return false;
        }
        let area = monitor.work_area();
        if !(0.0..=f64::from(area.size.width) / scale).contains(&point.x)
            || !(0.0..=f64::from(area.size.height) / scale).contains(&point.y)
        {
            return false;
        }
        let x = f64::from(area.position.x) + point.x * scale;
        let y = f64::from(area.position.y) + point.y * scale;
        let width = (20.0 * scale).round() as i32;
        let height = (7.0 * scale).round() as i32;
        let x = (x.round() as i32).saturating_sub(width / 2);
        let y = (y.round() as i32).saturating_sub(height / 2);
        let Some(hwnd) = marker().or_else(|| create(HWND(window.hwnd().ok()?.0))) else {
            return false;
        };
        unsafe {
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
            )
        }
        .is_ok()
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_PAINT => {
                paint(hwnd);
                LRESULT(0)
            }
            WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
            WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
            WM_NCDESTROY => {
                let _ = HANDLE.compare_exchange(
                    hwnd.0 as usize,
                    0,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
            }
            _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
        }
    }

    fn paint(hwnd: HWND) {
        let mut info = PAINTSTRUCT::default();
        let mut area = RECT::default();
        unsafe {
            let dc = BeginPaint(hwnd, &mut info);
            if !dc.0.is_null() && GetClientRect(hwnd, &mut area).is_ok() && area.bottom > 2 {
                let background = CreateSolidBrush(COLOR_KEY);
                FillRect(dc, &area, background);
                let outline = CreateSolidBrush(COLORREF(0x0044_2330));
                let inside = CreateSolidBrush(COLORREF(0x00ff_bcd7));
                let previous_pen = SelectObject(dc, GetStockObject(NULL_PEN));
                let previous_brush = SelectObject(dc, outline.into());
                let _ = RoundRect(dc, 0, 0, area.right, area.bottom, area.bottom, area.bottom);
                SelectObject(dc, inside.into());
                let inset = (area.bottom / 5).max(1);
                let radius = area.bottom - 2 * inset;
                let _ = RoundRect(
                    dc,
                    inset,
                    inset,
                    area.right - inset,
                    area.bottom - inset,
                    radius,
                    radius,
                );
                SelectObject(dc, previous_brush);
                SelectObject(dc, previous_pen);
                let _ = DeleteObject(background.into());
                let _ = DeleteObject(outline.into());
                let _ = DeleteObject(inside.into());
            }
            let _ = EndPaint(hwnd, &info);
        }
    }
}
