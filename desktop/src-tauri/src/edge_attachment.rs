use super::{Desktop, Mode, WindowState, game_session, overlay_window, surface::Kind, walk};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::{Mutex, Notify, oneshot};

#[cfg(all(windows, debug_assertions))]
#[path = "edge_fixture_windows.rs"]
mod native;

const SNAP: f64 = 16.0;
const FOLLOW: f64 = 16.0;
const LOST: &str = "companion://edge-lost";
const UNAVAILABLE: &str = "Посадка на окно доступна в отладочном режиме Windows.";
const STALE: &str = "Кромка окна или сцена изменилась.";

#[derive(Default)]
pub(super) struct Transport {
    serial: Mutex<()>,
    changed: Notify,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Point {
    pub x: f64,
    pub y: f64,
}

impl Point {
    fn distance(self, other: Self) -> f64 {
        (self.x - other.x).hypot(self.y - other.y)
    }

    fn add(self, offset: Self) -> Self {
        Self { x: self.x + offset.x, y: self.y + offset.y }
    }

    fn subtract(self, offset: Self) -> Self {
        Self { x: self.x - offset.x, y: self.y - offset.y }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct WindowIdentity {
    pub handle: usize,
    pub pid: u32,
    pub thread: u32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct FixtureEdge {
    pub token: usize,
    pub identity: Option<WindowIdentity>,
    pub left: f64,
    pub right: f64,
    pub top: f64,
}

impl FixtureEdge {
    fn safe_at(self, x: f64) -> bool {
        x.is_finite() && self.top.is_finite() && (self.left..=self.right).contains(&x)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Stamp {
    pub epoch: u64,
    pub scene_epoch: u64,
    pub revision: u64,
}

#[derive(Clone, Debug, Serialize)]
pub(super) struct Accepted {
    pub id: String,
    pub contact: Point,
    pub grip: Point,
}

#[derive(Clone, Serialize)]
struct Lost {
    id: String,
    stamp: Stamp,
}

#[derive(Clone, Debug)]
pub(super) struct Lease {
    pub id: String,
    pub stamp: Stamp,
    target: FixtureEdge,
    x_offset: f64,
    return_origin: Point,
    grip: Point,
    support: Option<Point>,
    last_frame: Option<u64>,
    accepted_at: Instant,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Support {
    Seat,
    Grip,
}

impl Lease {
    pub(super) fn begin(id: String, stamp: Stamp, target: FixtureEdge, origin: Point, seat: Point, grip: Point,
        return_origin: Point) -> Option<(Self, Accepted)> {
        let candidate = origin.add(seat);
        let hold = Point { x: candidate.x, y: target.top };
        if !target.safe_at(hold.x) || candidate.distance(hold) > SNAP {
            return None;
        }
        let grip = origin.add(grip);
        if !grip.x.is_finite() || !grip.y.is_finite() {
            return None;
        }
        let accepted = Accepted { id: id.clone(), contact: hold, grip };
        Some((Self { id, stamp, target, x_offset: hold.x - target.left, return_origin, grip,
            support: None, last_frame: None, accepted_at: Instant::now() }, accepted))
    }

    fn contact(&self) -> Point {
        Point { x: self.target.left + self.x_offset, y: self.target.top }
    }

    pub(super) fn return_origin(&self) -> Point {
        self.return_origin
    }

    pub(super) fn follow(&mut self, next: FixtureEdge) -> bool {
        let previous = self.contact();
        let new = Point { x: next.left + self.x_offset, y: next.top };
        if next.token != self.target.token || next.identity != self.target.identity
            || !next.safe_at(new.x) || previous.distance(new) > FOLLOW
            || (next.right - next.left - (self.target.right - self.target.left)).abs() > 0.1
        {
            return false;
        }
        self.target = next;
        true
    }

    pub(super) fn present(&mut self, serial: u64, support: Support, offset: Point) -> Option<Point> {
        if self.last_frame.is_some_and(|last| serial <= last) || !offset.x.is_finite() || !offset.y.is_finite() {
            return None;
        }
        // A grip-supported transition can only precede stable seat support.
        // Lifting first transfers ownership to a separately checked drag lease.
        let (contact, seated) = match support {
            Support::Seat => (self.contact(), true),
            Support::Grip if self.support.is_none() => (self.grip, false),
            Support::Grip => return None,
        };
        self.last_frame = Some(serial);
        self.support = seated.then_some(offset);
        Some(contact.subtract(offset))
    }

    pub(super) fn settled_origin(&self) -> Option<Point> {
        self.support.map(|offset| self.contact().subtract(offset))
    }

    fn waiting_for_first_frame(&self) -> bool {
        self.last_frame.is_none() && self.accepted_at.elapsed() > Duration::from_millis(1200)
    }
}

#[cfg(all(windows, debug_assertions))]
fn select(window: &WebviewWindow, contact: Point) -> Option<FixtureEdge> {
    native::select(window, contact)
}

#[cfg(not(all(windows, debug_assertions)))]
fn select(_: &WebviewWindow, _: Point) -> Option<FixtureEdge> {
    None
}

#[cfg(all(windows, debug_assertions))]
fn sample(window: &WebviewWindow, target: FixtureEdge, contact: Point) -> Option<FixtureEdge> {
    native::follow(window, target, contact)
}

#[cfg(not(all(windows, debug_assertions)))]
fn sample(_: &WebviewWindow, _: FixtureEdge, _: Point) -> Option<FixtureEdge> {
    None
}

#[tauri::command]
pub(super) fn edge_fixture_available(window: WebviewWindow) -> bool {
    if window.label() != "overlay" {
        return false;
    }
    #[cfg(all(windows, debug_assertions))]
    return native::available() && crate::platform::selective_overlay_input(window.app_handle());
    #[cfg(not(all(windows, debug_assertions)))]
    false
}

fn current(state: &WindowState, stamp: Stamp) -> bool {
    state.mode.mode == Mode::Desktop && state.mode.interactive && state.overlay_ready
        && !state.input_locked && matches!(state.surface.kind, Kind::Closed | Kind::Actions)
        && state.mode.revision == stamp.revision && state.walk.edge_epoch(stamp.epoch)
        && state.overlay.as_ref().is_some_and(|snapshot| {
            snapshot["avatar"]["id"] == "yoruichi" && snapshot["avatar"]["framing"] == "full"
                && snapshot["avatar"]["motion"] == true && snapshot["walk"]["overlay_drag"] == true
                && snapshot["walk"]["reduced"] != true && snapshot["walk"]["speech_busy"] != true
                && (snapshot["walk"]["busy"] != true || snapshot["walk"]["speech_busy"] == false)
                && snapshot["walk"]["quiet"] != true && snapshot["actions_suppressed"] != true
                && snapshot["animation"]["epoch"].as_u64() == Some(stamp.scene_epoch)
        })
}

async fn move_checked(window: &WebviewWindow, id: &str, stamp: Stamp, origin: Point, restore: bool) -> Result<(), String> {
    let target = window.clone();
    let id = id.to_owned();
    let (result, receive) = oneshot::channel();
    window.run_on_main_thread(move || {
        let desktop = target.state::<Desktop>();
        let allowed = {
            let state = desktop.window.lock().unwrap();
            if restore {
                state.edge.is_none() && state.mode.mode == Mode::Desktop && state.mode.revision == stamp.revision
                    && state.walk.edge_epoch(stamp.epoch) && state.overlay.as_ref().is_some_and(|snapshot| {
                        snapshot["animation"]["epoch"].as_u64() == Some(stamp.scene_epoch)
                    })
            } else {
                state.edge.as_ref().is_some_and(|lease| lease.id == id) && current(&state, stamp)
            }
        };
        let outcome = if allowed { walk::move_edge(&target, origin, restore) } else { Err(STALE.into()) };
        let _ = result.send(outcome);
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|_| STALE.to_owned())?
}

async fn revoke(window: &WebviewWindow, id: &str, restore: bool, notify: bool) {
    let desktop = window.state::<Desktop>();
    let lease = {
        let mut state = desktop.window.lock().unwrap();
        if state.edge.as_ref().is_none_or(|lease| lease.id != id) {
            return;
        }
        state.edge.take().unwrap()
    };
    if restore {
        let _ = move_checked(window, &lease.id, lease.stamp, lease.return_origin(), true).await;
    }
    if notify {
        let _ = window.app_handle().emit_to("overlay", LOST, Lost { id: lease.id, stamp: lease.stamp });
    }
    desktop.edge.changed.notify_one();
}

#[tauri::command]
pub(super) async fn attach_overlay_edge(window: WebviewWindow, stamp: Stamp, drag_id: String,
    seat: Point, grip: Point, hold: Point) -> Result<Option<Accepted>, String> {
    if !edge_fixture_available(window.clone()) {
        return Err(UNAVAILABLE.into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    if game_session::blocks_desktop_initiative(app) || desktop.capture.is_running() {
        return Ok(None);
    }
    let (position, bounds) = walk::edge_window(&window)?;
    if !bounds.anchor(seat) || !bounds.anchor(grip) || !bounds.anchor(hold) {
        return Ok(None);
    }
    let return_point = |state: &WindowState| {
        if state.edge.is_some() || !current(state, stamp) {
            return None;
        }
        state.walk.edge_drag_origin(&drag_id)
    };
    if return_point(&desktop.window.lock().unwrap()).is_none() {
        return Err(STALE.into());
    }
    let Some(target) = select(&window, position.add(seat)) else { return Ok(None) };
    let mut state = desktop.window.lock().unwrap();
    let return_origin = return_point(&state).ok_or(STALE)?;
    let id = uuid::Uuid::new_v4().to_string();
    let Some((lease, accepted)) = Lease::begin(id, stamp, target, position, seat, grip, return_origin) else { return Ok(None) };
    if !bounds.origin(accepted.contact.subtract(hold)) {
        return Ok(None);
    }
    state.walk.finish_edge_drag();
    state.edge = Some(lease);
    desktop.edge.changed.notify_one();
    Ok(Some(accepted))
}

#[tauri::command]
pub(super) async fn present_overlay_edge(window: WebviewWindow, id: String, frame: u64, support: Support,
    offset: Point) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err(UNAVAILABLE.into());
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    let geometry = walk::edge_window(&window).ok();
    let visible = window.is_visible().unwrap_or(false) && !desktop.capture.is_running()
        && !game_session::blocks_desktop_initiative(window.app_handle());
    let placement = geometry.and_then(|(position, bounds)| {
        if !bounds.anchor(offset) || !visible {
            return None;
        }
        let mut state = desktop.window.lock().unwrap();
        let mut candidate = state.edge.as_ref().filter(|lease| lease.id == id)?.clone();
        if !current(&state, candidate.stamp) {
            return None;
        }
        let origin = candidate.present(frame, support, offset)?;
        if !bounds.origin(origin) {
            return None;
        }
        let stamp = candidate.stamp;
        state.edge = Some(candidate);
        Some((position, origin, stamp))
    });
    let Some((position, origin, stamp)) = placement else {
        revoke(&window, &id, true, true).await;
        return Err(STALE.into());
    };
    if origin.distance(position) > 0.3 && let Err(error) = move_checked(&window, &id, stamp, origin, false).await {
        revoke(&window, &id, true, true).await;
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn detach_overlay_edge(window: WebviewWindow, id: String, restore: bool) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err(UNAVAILABLE.into());
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    revoke(&window, &id, restore, false).await;
    Ok(())
}

pub(super) async fn run(app: AppHandle) {
    if !cfg!(all(windows, debug_assertions)) {
        return;
    }
    let desktop = app.state::<Desktop>();
    loop {
        let changed = desktop.edge.changed.notified();
        let active = desktop.window.lock().unwrap().edge.is_some();
        tokio::select! {
            _ = desktop.shutdown.cancelled() => break,
            _ = changed => continue,
            _ = tokio::time::sleep(Duration::from_millis(300)), if active => {},
        }
        let _guard = desktop.edge.serial.lock().await;
        let Ok(window) = overlay_window(&app) else { continue };
        let eligible = !game_session::blocks_desktop_initiative(&app) && !desktop.capture.is_running()
            && window.is_visible().unwrap_or(false) && walk::edge_window(&window).is_ok();
        let target = desktop.window.lock().unwrap().edge.as_ref().map(|lease| (lease.target, lease.contact()));
        let next = target
            .filter(|_| eligible)
            .and_then(|(target, contact)| sample(&window, target, contact));
        let (id, stamp, goal, lost) = {
            let mut state = desktop.window.lock().unwrap();
            let Some(lease) = state.edge.as_ref() else { continue };
            let id = lease.id.clone();
            let stamp = lease.stamp;
            if !lease.waiting_for_first_frame() && current(&state, lease.stamp)
                && next.is_some_and(|sample| state.edge.as_mut().unwrap().follow(sample))
            {
                (id, stamp, state.edge.as_ref().and_then(Lease::settled_origin), false)
            } else {
                (id, stamp, None, true)
            }
        };
        if lost {
            revoke(&window, &id, true, true).await;
        } else if let Some(goal) = goal && move_checked(&window, &id, stamp, goal, false).await.is_err() {
            revoke(&window, &id, true, true).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TARGET: FixtureEdge = FixtureEdge {
        token: 17,
        identity: Some(WindowIdentity { handle: 17, pid: 18, thread: 19 }),
        left: -1000.0,
        right: -600.0,
        top: 350.0,
    };
    const STAMP: Stamp = Stamp { epoch: 1, scene_epoch: 2, revision: 3 };
    const POINT: Point = Point { x: -950.0, y: 200.0 };
    const SEAT: Point = Point { x: 120.0, y: 134.0 };
    const GRIP: Point = Point { x: 100.0, y: 60.0 };
    const RETURN: Point = Point { x: -1100.0, y: 380.0 };

    #[test]
    fn snaps_inside_safe_segment_in_monitor_logical_coordinates() {
        let (mut lease, accepted) = Lease::begin("first".into(), STAMP, TARGET, POINT, SEAT, GRIP, RETURN).unwrap();
        assert_eq!(lease.id, "first");
        assert_eq!(lease.stamp, STAMP);
        assert_eq!(accepted.contact, Point { x: -830.0, y: 350.0 });
        assert_eq!(lease.return_origin(), RETURN);
        assert_eq!(lease.present(1, Support::Grip, GRIP), Some(POINT));
        assert_eq!(lease.present(2, Support::Seat, SEAT), Some(Point { x: -950.0, y: 216.0 }));
        assert!(lease.present(3, Support::Grip, GRIP).is_none());
        assert!(lease.present(2, Support::Seat, SEAT).is_none());
        assert!(Lease::begin("outside".into(), STAMP, TARGET, POINT, Point { x: 5.0, y: 133.0 }, GRIP, RETURN).is_none());
    }

    #[test]
    fn follows_slow_movement_and_rejects_reuse_or_geometry_changes() {
        let (mut lease, _) = Lease::begin("first".into(), STAMP, TARGET, POINT, SEAT, GRIP, RETURN).unwrap();
        lease.present(1, Support::Seat, SEAT).unwrap();
        let small = FixtureEdge { left: -993.0, right: -593.0, top: 343.0, ..TARGET };
        assert!(lease.follow(small));
        assert_eq!(lease.settled_origin(), Some(Point { x: -943.0, y: 209.0 }));
        assert!(!lease.follow(FixtureEdge { token: 18, ..small }));
        assert!(!lease.follow(FixtureEdge {
            identity: Some(WindowIdentity { handle: 17, pid: 20, thread: 19 }),
            ..small
        }));
        assert!(!lease.follow(FixtureEdge { top: 260.0, ..small }));
        assert!(!lease.follow(FixtureEdge { right: -550.0, ..small }));
        assert_eq!(lease.return_origin(), RETURN);
    }
}
