use super::{Envelope, FixtureEdge, Point, SupportSample, WindowIdentity};
use std::mem::size_of;
use tauri::WebviewWindow;
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HWND, LPARAM, POINT, RECT},
        Graphics::{
            Dwm::{
                DWMWA_CAPTION_BUTTON_BOUNDS, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
                DwmGetWindowAttribute,
            },
            Gdi::{MONITOR_DEFAULTTONULL, MonitorFromWindow},
        },
        System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                EnumWindows, GA_ROOT, GW_OWNER, GWL_EXSTYLE, GWL_STYLE, GetAncestor, GetClassNameW,
                GetCursorPos, GetShellWindow, GetWindow, GetWindowLongPtrW, GetWindowRect,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed, WS_CHILD,
                WS_EX_DLGMODALFRAME, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
                WS_EX_TRANSPARENT,
            },
        },
    },
    core::BOOL,
};

#[cfg(debug_assertions)]
use windows::{Win32::UI::WindowsAndMessaging::GetPropW, core::w};

#[cfg(debug_assertions)]
const FIXTURE_ENV: &str = "COMPANION_EDGE_FIXTURE";

#[cfg(debug_assertions)]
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
    #[cfg(debug_assertions)]
    if std::env::var_os(FIXTURE_ENV).is_some() && fixture().is_none() {
        return false;
    }
    true
}

fn attribute<T: Default>(
    hwnd: HWND,
    name: windows::Win32::Graphics::Dwm::DWMWINDOWATTRIBUTE,
) -> Option<T> {
    let mut value = T::default();
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            name,
            (&mut value as *mut T).cast(),
            size_of::<T>() as u32,
        )
        .ok()?;
    }
    Some(value)
}

fn bounds(hwnd: HWND) -> Option<RECT> {
    if !unsafe { IsWindowVisible(hwnd).as_bool() }
        || unsafe { IsIconic(hwnd).as_bool() }
        || attribute::<u32>(hwnd, DWMWA_CLOAKED)? != 0
    {
        return None;
    }
    let area = attribute::<RECT>(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS)?;
    (area.left < area.right && area.top < area.bottom).then_some(area)
}

unsafe extern "system" fn collect(hwnd: HWND, data: LPARAM) -> BOOL {
    unsafe { &mut *(data.0 as *mut Vec<HWND>) }.push(hwnd);
    true.into()
}

fn visible_windows() -> Vec<(HWND, RECT)> {
    let mut windows = Vec::new();
    if unsafe {
        EnumWindows(
            Some(collect),
            LPARAM((&mut windows as *mut Vec<HWND>) as isize),
        )
    }
    .is_err()
    {
        return Vec::new();
    }
    windows
        .into_iter()
        .filter_map(|hwnd| Some((hwnd, bounds(hwnd)?)))
        .collect()
}

fn identity(target: HWND) -> Option<WindowIdentity> {
    let mut pid = 0;
    let thread = unsafe { GetWindowThreadProcessId(target, Some(&mut pid)) };
    if thread == 0 || pid == 0 || pid == std::process::id() {
        return None;
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut birth = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let creation =
        unsafe { GetProcessTimes(process, &mut birth, &mut exit, &mut kernel, &mut user) };
    let _ = unsafe { CloseHandle(process) };
    creation.ok()?;
    Some(WindowIdentity {
        handle: target.0 as usize,
        pid,
        thread,
        birth: (u64::from(birth.dwHighDateTime) << 32) | u64::from(birth.dwLowDateTime),
    })
}

fn ordinary(target: HWND) -> Option<WindowIdentity> {
    let style = unsafe { GetWindowLongPtrW(target, GWL_STYLE) } as u32;
    let ex_style = unsafe { GetWindowLongPtrW(target, GWL_EXSTYLE) } as u32;
    let floating = WS_EX_TOOLWINDOW.0
        | WS_EX_NOACTIVATE.0
        | WS_EX_LAYERED.0
        | WS_EX_TRANSPARENT.0
        | WS_EX_DLGMODALFRAME.0;
    let mut class = [0; 128];
    let length = usize::try_from(unsafe { GetClassNameW(target, &mut class) }).ok()?;
    let class = String::from_utf16_lossy(&class[..length]);
    if class.is_empty()
        || matches!(
            class.as_str(),
            "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Progman"
                | "WorkerW"
                | "#32768"
                | "tooltips_class32"
        )
        || target == unsafe { GetShellWindow() }
        || unsafe { GetAncestor(target, GA_ROOT) } != target
        || unsafe { IsZoomed(target).as_bool() }
        || style & WS_CHILD.0 != 0
        || ex_style & floating != 0
        || unsafe { GetWindow(target, GW_OWNER) }.is_ok()
    {
        return None;
    }
    identity(target)
}

#[cfg(debug_assertions)]
fn marked(target: HWND, expected_pid: u32, token: usize) -> bool {
    identity(target).is_some_and(|owner| owner.pid == expected_pid)
        && unsafe { GetPropW(target, w!("CompanionLab.EdgeFixture")) }.0 as usize == token
}

struct Display {
    overlay: HWND,
    scale: f64,
    work: RECT,
}

impl Display {
    fn new(window: &WebviewWindow) -> Option<Self> {
        if !crate::platform::input_desktop() {
            return None;
        }
        let overlay = HWND(window.hwnd().ok()?.0);
        let dpi = unsafe { GetDpiForWindow(overlay) };
        let monitor = window.current_monitor().ok().flatten()?;
        let work = monitor.work_area();
        Some(Self {
            overlay,
            scale: monitor.scale_factor(),
            work: RECT {
                left: work.position.x,
                top: work.position.y,
                right: work
                    .position
                    .x
                    .checked_add(i32::try_from(work.size.width).ok()?)?,
                bottom: work
                    .position
                    .y
                    .checked_add(i32::try_from(work.size.height).ok()?)?,
            },
        })
        .filter(|display| dpi > 0 && (0.5..=8.0).contains(&display.scale))
    }

    fn logical(&self, x: i32, y: i32) -> Point {
        Point {
            x: (f64::from(x) - f64::from(self.work.left)) / self.scale,
            y: (f64::from(y) - f64::from(self.work.top)) / self.scale,
        }
    }

    fn pixels(&self, value: f64) -> i32 {
        (value * self.scale).ceil() as i32
    }

    fn pointer(&self, remembered: Option<Point>) -> Option<(Point, i32)> {
        if let Some(point) = remembered
            && point.x.is_finite()
            && point.y.is_finite()
        {
            let x = f64::from(self.work.left) + point.x * self.scale;
            if (f64::from(self.work.left)..f64::from(self.work.right)).contains(&x) {
                return Some((point, x.round() as i32));
            }
        }
        let mut cursor = POINT::default();
        unsafe { GetCursorPos(&mut cursor) }.ok()?;
        Some((self.logical(cursor.x, cursor.y), cursor.x))
    }

    fn same_monitor(&self, target: HWND) -> bool {
        unsafe {
            MonitorFromWindow(self.overlay, MONITOR_DEFAULTTONULL)
                == MonitorFromWindow(target, MONITOR_DEFAULTTONULL)
        }
    }
}

fn caption_start(target: HWND, area: RECT, fallback: i32) -> i32 {
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(target, &mut rect) }.is_ok()
        && let Some(buttons) = attribute::<RECT>(target, DWMWA_CAPTION_BUTTON_BOUNDS)
        && buttons.left < buttons.right
        && buttons.top < buttons.bottom
        && let Some(left) = rect.left.checked_add(buttons.left)
        && (area.left..area.right).contains(&left)
    {
        return left;
    }
    area.right.saturating_sub(fallback)
}

struct Probe<'a> {
    display: &'a Display,
    above: &'a [(HWND, RECT)],
    target: HWND,
    area: RECT,
    owner: Option<WindowIdentity>,
    token: usize,
}

fn subtract_occupied(available: Vec<(i32, i32)>, occupied: (i32, i32)) -> Vec<(i32, i32)> {
    let (left, right) = occupied;
    available
        .into_iter()
        .flat_map(|(start, end)| {
            if left >= end || right <= start {
                [(start, end), (0, 0)]
            } else {
                [(start, end.min(left)), (start.max(right), end)]
            }
        })
        .filter(|(start, end)| start < end)
        .collect()
}

impl Probe<'_> {
    fn segments(&self, envelope: Envelope) -> Vec<FixtureEdge> {
        let display = self.display;
        let area = self.area;
        let work = display.work;
        let top = area.top.saturating_sub(display.pixels(envelope.above));
        let bottom = area.top.saturating_add(display.pixels(envelope.below));
        if !display.same_monitor(self.target)
            || top < work.top
            || bottom > work.bottom
            || (area.left <= work.left && area.right >= work.right)
        {
            return Vec::new();
        }
        let (left, right) = if self.owner.is_some() {
            (
                area.left.saturating_add(display.pixels(44.0)),
                caption_start(self.target, area, display.pixels(164.0))
                    .saturating_sub(display.pixels(8.0)),
            )
        } else {
            let margin = display.pixels(112.0);
            (
                area.left.saturating_add(margin),
                area.right.saturating_sub(margin),
            )
        };
        let mut available = vec![(left.max(work.left), right.min(work.right))];
        for &(hwnd, window) in self.above {
            if hwnd == display.overlay
                || super::super::edge_marker::is_marker(hwnd)
                || window.bottom <= top
                || window.top >= bottom
            {
                continue;
            }
            available = subtract_occupied(available, (window.left, window.right));
        }
        available
            .into_iter()
            .filter_map(|(start, end)| {
                let left = display.logical(
                    start.saturating_add(display.pixels(envelope.left)),
                    area.top,
                );
                let right = display
                    .logical(end.saturating_sub(display.pixels(envelope.right)), area.top)
                    .x;
                (left.x < right).then_some(FixtureEdge {
                    token: self.token,
                    identity: self.owner,
                    frame_left: display.logical(area.left, area.top).x,
                    left: left.x,
                    right,
                    top: left.y,
                })
            })
            .collect()
    }
}

fn nearest(edges: &[FixtureEdge], position: Point, distance: f64) -> Option<(FixtureEdge, Point)> {
    // Leaving the safe interval means the cursor is over another part of the window.
    edges.iter().copied().find_map(|edge| {
        let contact = Point {
            x: position.x,
            y: edge.top,
        };
        (edge.safe_at(position.x) && position.distance(contact) <= distance)
            .then_some((edge, contact))
    })
}

fn stabilize_contact(
    pointer: Option<(FixtureEdge, Point)>,
    seat: Option<(FixtureEdge, Point)>,
    previous: Option<Point>,
) -> Option<(FixtureEdge, Point)> {
    match (pointer, seat, previous) {
        (Some(pointer), Some(seat), Some(previous))
            if previous.distance(seat.1) < previous.distance(pointer.1) =>
        {
            Some(seat)
        }
        (pointer, seat, _) => pointer.or(seat),
    }
}

pub(super) fn select(
    window: &WebviewWindow,
    seat: Point,
    previous: Option<(FixtureEdge, Point)>,
    envelope: Envelope,
    remembered: Option<Point>,
) -> Option<(FixtureEdge, Point)> {
    let display = Display::new(window)?;
    let windows = visible_windows();
    #[cfg(debug_assertions)]
    if std::env::var_os(FIXTURE_ENV).is_some() {
        let (pid, target, token) = fixture()?;
        if !marked(target, pid, token) {
            return None;
        }
        let index = windows.iter().position(|(hwnd, _)| *hwnd == target)?;
        let edges = Probe {
            display: &display,
            above: &windows[..index],
            target,
            area: windows[index].1,
            owner: None,
            token,
        }
        .segments(envelope);
        return nearest(&edges, seat, super::SNAP);
    }

    let (pointer, cursor_x) = display.pointer(remembered)?;
    let mut next = None;
    for (index, &(target, area)) in windows.iter().enumerate() {
        let top = display.logical(area.left, area.top).y;
        if (top - pointer.y).abs() > super::RELEASE && (top - seat.y).abs() > super::RELEASE {
            continue;
        }
        let Some(owner) = ordinary(target) else {
            continue;
        };
        let edges = Probe {
            display: &display,
            above: &windows[..index],
            target,
            area,
            owner: Some(owner),
            token: owner.handle,
        }
        .segments(envelope);
        let prior_contact = previous
            .filter(|(edge, _)| edge.identity == Some(owner))
            .map(|(_, contact)| contact);
        let radius = if prior_contact.is_some() {
            super::RELEASE
        } else {
            super::SNAP
        };
        let over_caption_control = (top - pointer.y).abs() <= radius
            && (area.left..area.right).contains(&cursor_x)
            && (cursor_x <= area.left.saturating_add(display.pixels(44.0))
                || cursor_x >= caption_start(target, area, display.pixels(164.0)));
        let result = stabilize_contact(
            nearest(&edges, pointer, radius),
            if over_caption_control {
                None
            } else {
                nearest(&edges, seat, radius)
            },
            prior_contact,
        );
        if let Some(result) = result {
            if prior_contact.is_some() || previous.is_none() {
                return Some(result);
            }
            next.get_or_insert(result);
        }
    }
    next
}

pub(super) fn near(
    window: &WebviewWindow,
    contact: Point,
    seat: Point,
    remembered: Option<Point>,
) -> bool {
    let Some(display) = Display::new(window) else {
        return true;
    };
    seat.distance(contact) <= super::RELEASE
        || display
            .pointer(remembered)
            .is_some_and(|(point, _)| point.distance(contact) <= super::RELEASE)
}

pub(super) fn follow(
    window: &WebviewWindow,
    previous: FixtureEdge,
    contact: Point,
    envelope: Envelope,
) -> SupportSample {
    let Some(display) = Display::new(window) else {
        return SupportSample::Lost;
    };
    let (target, owner) = if let Some(owner) = previous.identity {
        let target = HWND(owner.handle as *mut _);
        if ordinary(target) != Some(owner) {
            return SupportSample::Lost;
        }
        (target, Some(owner))
    } else {
        #[cfg(debug_assertions)]
        {
            let Some((pid, target, token)) = fixture() else {
                return SupportSample::Lost;
            };
            if token != previous.token || !marked(target, pid, token) {
                return SupportSample::Lost;
            }
            (target, None)
        }
        #[cfg(not(debug_assertions))]
        return SupportSample::Lost;
    };
    let windows = visible_windows();
    let Some(index) = windows.iter().position(|(hwnd, _)| *hwnd == target) else {
        return if bounds(target).is_some() {
            SupportSample::Obscured
        } else {
            SupportSample::Lost
        };
    };
    let offset = contact.x - previous.frame_left;
    let probe = Probe {
        display: &display,
        above: &windows[..index],
        target,
        area: windows[index].1,
        owner,
        token: previous.token,
    };
    let supported = |edge: &FixtureEdge| edge.safe_at(edge.frame_left + offset);
    if let Some(edge) = probe.segments(envelope).into_iter().find(supported) {
        return SupportSample::Clear(edge);
    }
    if (Probe {
        above: &[],
        ..probe
    })
    .segments(envelope)
    .iter()
    .any(supported)
    {
        SupportSample::Obscured
    } else {
        SupportSample::Lost
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_existing_preview_prefers_the_nearer_contact_when_both_routes_are_safe() {
        let edge = FixtureEdge {
            token: 1,
            identity: None,
            frame_left: 0.0,
            left: 100.0,
            right: 700.0,
            top: 350.0,
        };
        let pointer = Some((edge, Point { x: 301.0, y: 350.0 }));
        let seat = Some((edge, Point { x: 201.0, y: 350.0 }));
        assert_eq!(stabilize_contact(pointer, seat, None), pointer);
        assert_eq!(
            stabilize_contact(pointer, seat, Some(Point { x: 210.0, y: 350.0 })),
            seat
        );
        assert_eq!(stabilize_contact(None, seat, None), seat);
    }

    #[test]
    fn occlusion_preserves_each_visible_portion_of_a_window_edge() {
        let open = subtract_occupied(vec![(-600, 100)], (-450, -150));
        assert_eq!(open, vec![(-600, -450), (-150, 100)]);
        let open = subtract_occupied(open, (-500, 35));
        assert_eq!(open, vec![(-600, -500), (35, 100)]);
        assert!(subtract_occupied(open, (-650, 200)).is_empty());
    }

    #[test]
    fn hysteresis_expands_vertical_tolerance_without_crossing_protected_intervals() {
        let edge = FixtureEdge {
            token: 1,
            identity: None,
            frame_left: -900.0,
            left: -800.0,
            right: -500.0,
            top: 350.0,
        };
        let pointer = Point {
            x: -700.0,
            y: 380.0,
        };
        assert!(nearest(&[edge], pointer, super::super::SNAP).is_none());
        assert_eq!(
            nearest(&[edge], pointer, super::super::RELEASE),
            Some((
                edge,
                Point {
                    y: 350.0,
                    ..pointer
                }
            ))
        );
        assert!(
            nearest(
                &[edge],
                Point {
                    x: -490.0,
                    ..pointer
                },
                super::super::RELEASE
            )
            .is_none()
        );
    }
}
