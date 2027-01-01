use super::{Desktop, Mode, WindowState, game_session, overlay_window, surface::Kind, walk};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::{Mutex, Notify, oneshot};

#[cfg(windows)]
#[path = "edge_fixture_windows.rs"]
mod native;

const SNAP: f64 = 24.0;
const RELEASE: f64 = 36.0;
const LOST: &str = "companion://edge-lost";
const UNAVAILABLE: &str = "Посадка на окно доступна в Windows с выборочной обработкой ввода.";
const STALE: &str = "Кромка окна или сцена изменилась.";

#[derive(Default)]
pub(super) struct Transport {
    serial: Mutex<()>,
    changed: Notify,
    preview: std::sync::Mutex<Option<Preview>>,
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
        Self {
            x: self.x + offset.x,
            y: self.y + offset.y,
        }
    }

    fn subtract(self, offset: Self) -> Self {
        Self {
            x: self.x - offset.x,
            y: self.y - offset.y,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct WindowIdentity {
    pub handle: usize,
    pub pid: u32,
    pub thread: u32,
    pub birth: u64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct FixtureEdge {
    pub token: usize,
    pub identity: Option<WindowIdentity>,
    pub frame_left: f64,
    pub left: f64,
    pub right: f64,
    pub top: f64,
}

pub(super) enum SupportSample {
    Clear(FixtureEdge),
    Obscured,
    Lost,
}

impl SupportSample {
    fn clear(self) -> Option<FixtureEdge> {
        match self {
            Self::Clear(target) => Some(target),
            Self::Obscured | Self::Lost => None,
        }
    }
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

#[derive(Clone, Debug)]
struct Preview {
    id: String,
    stamp: Stamp,
    drag_id: String,
    target: FixtureEdge,
    contact: Point,
    envelope: Envelope,
    accepted_at: Instant,
    confirmed: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Envelope {
    left: f64,
    right: f64,
    above: f64,
    below: f64,
}

impl Envelope {
    fn valid(self) -> bool {
        [self.left, self.right, self.above, self.below]
            .into_iter()
            .all(|extent| (0.0..=1200.0).contains(&extent))
    }
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(super) enum PreviewResult {
    Candidate { id: String, point: Point },
    Lost,
    None,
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
    envelope: Envelope,
    support: Option<Point>,
    obscured: bool,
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
    fn begin(
        id: String,
        stamp: Stamp,
        target: FixtureEdge,
        hold: Point,
        grip: Point,
        return_origin: Point,
        envelope: Envelope,
    ) -> Option<(Self, Accepted)> {
        if !target.safe_at(hold.x) || hold.y != target.top {
            return None;
        }
        if !grip.x.is_finite() || !grip.y.is_finite() {
            return None;
        }
        let accepted = Accepted {
            id: id.clone(),
            contact: hold,
            grip,
        };
        Some((
            Self {
                id,
                stamp,
                target,
                x_offset: hold.x - target.frame_left,
                return_origin,
                grip,
                envelope,
                support: None,
                obscured: false,
                last_frame: None,
                accepted_at: Instant::now(),
            },
            accepted,
        ))
    }

    fn contact(&self) -> Point {
        Point {
            x: self.target.frame_left + self.x_offset,
            y: self.target.top,
        }
    }

    pub(super) fn return_origin(&self) -> Point {
        self.return_origin
    }

    pub(super) fn follow(&mut self, next: FixtureEdge) -> bool {
        let new = Point {
            x: next.frame_left + self.x_offset,
            y: next.top,
        };
        if next.token != self.target.token
            || next.identity != self.target.identity
            || !next.safe_at(new.x)
            || (self.support.is_none() && new.distance(self.contact()) > 2.0)
        {
            return false;
        }
        self.target = next;
        true
    }

    fn observe(&mut self, sample: SupportSample) -> bool {
        match sample {
            SupportSample::Clear(target) => {
                self.obscured = false;
                self.follow(target)
            }
            // Foreground activation can briefly reorder windows. Keep the existing support
            // through one probe without moving it through an obstructed corridor.
            SupportSample::Obscured if self.support.is_some() && !self.obscured => {
                self.obscured = true;
                true
            }
            SupportSample::Obscured | SupportSample::Lost => false,
        }
    }

    pub(super) fn present(
        &mut self,
        serial: u64,
        support: Support,
        offset: Point,
    ) -> Option<Point> {
        if self.last_frame.is_some_and(|last| serial <= last)
            || !offset.x.is_finite()
            || !offset.y.is_finite()
        {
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

#[cfg(windows)]
fn select(
    window: &WebviewWindow,
    contact: Point,
    previous: Option<(FixtureEdge, Point)>,
    envelope: Envelope,
    pointer: Option<Point>,
) -> Option<(FixtureEdge, Point)> {
    native::select(window, contact, previous, envelope, pointer)
}

#[cfg(not(windows))]
fn select(
    _: &WebviewWindow,
    _: Point,
    _: Option<(FixtureEdge, Point)>,
    _: Envelope,
    _: Option<Point>,
) -> Option<(FixtureEdge, Point)> {
    None
}

#[cfg(windows)]
fn sample(
    window: &WebviewWindow,
    target: FixtureEdge,
    contact: Point,
    envelope: Envelope,
) -> SupportSample {
    native::follow(window, target, contact, envelope)
}

#[cfg(not(windows))]
fn sample(_: &WebviewWindow, _: FixtureEdge, _: Point, _: Envelope) -> SupportSample {
    SupportSample::Lost
}

#[tauri::command]
pub(super) fn edge_fixture_available(window: WebviewWindow) -> bool {
    if window.label() != "overlay" {
        return false;
    }
    #[cfg(windows)]
    return native::available() && crate::platform::selective_overlay_input(window.app_handle());
    #[cfg(not(windows))]
    false
}

fn current(state: &WindowState, stamp: Stamp) -> bool {
    state.mode.mode == Mode::Desktop
        && state.mode.interactive
        && state.overlay_ready
        && !state.input_locked
        && state.mode.revision == stamp.revision
        && state.walk.edge_epoch(stamp.epoch)
        && state.overlay.as_ref().is_some_and(|snapshot| {
            snapshot["avatar"]["id"] == "yoruichi"
                && snapshot["avatar"]["framing"] == "full"
                && snapshot["avatar"]["motion"] == true
                && snapshot["walk"]["overlay_drag"] == true
                && snapshot["walk"]["reduced"] != true
                && snapshot["actions_suppressed"] != true
                && snapshot["animation"]["epoch"].as_u64() == Some(stamp.scene_epoch)
        })
}

fn can_attach(state: &WindowState, stamp: Stamp) -> bool {
    current(state, stamp)
        && matches!(state.surface.kind, Kind::Closed | Kind::Actions)
        && state
            .overlay
            .as_ref()
            .is_some_and(|snapshot| snapshot["walk"]["speech_busy"] != true)
}

async fn move_checked(
    window: &WebviewWindow,
    id: &str,
    stamp: Stamp,
    origin: Point,
    restore: bool,
) -> Result<(), String> {
    let target = window.clone();
    let id = id.to_owned();
    let (result, receive) = oneshot::channel();
    window
        .run_on_main_thread(move || {
            let desktop = target.state::<Desktop>();
            let allowed = {
                let state = desktop.window.lock().unwrap();
                if restore {
                    state.edge.is_none()
                        && state.mode.mode == Mode::Desktop
                        && state.mode.revision == stamp.revision
                        && state.walk.edge_epoch(stamp.epoch)
                        && state.overlay.as_ref().is_some_and(|snapshot| {
                            snapshot["animation"]["epoch"].as_u64() == Some(stamp.scene_epoch)
                        })
                } else {
                    state.edge.as_ref().is_some_and(|lease| lease.id == id)
                        && current(&state, stamp)
                }
            };
            let outcome = if allowed {
                walk::move_edge(&target, origin, restore)
            } else {
                Err(STALE.into())
            };
            let _ = result.send(outcome);
        })
        .map_err(|error| error.to_string())?;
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
        let _ = window.app_handle().emit_to(
            "overlay",
            LOST,
            Lost {
                id: lease.id,
                stamp: lease.stamp,
            },
        );
    }
    desktop.edge.changed.notify_one();
}

#[cfg(windows)]
fn near(window: &WebviewWindow, contact: Point, seat: Point, pointer: Option<Point>) -> bool {
    native::near(window, contact, seat, pointer)
}

#[cfg(not(windows))]
fn near(_: &WebviewWindow, _: Point, _: Point, _: Option<Point>) -> bool {
    false
}

#[tauri::command]
pub(super) async fn preview_overlay_edge(
    window: WebviewWindow,
    stamp: Stamp,
    drag_id: String,
    seat: Point,
    hold: Point,
    envelope: Envelope,
    origin: Option<Point>,
    pointer: Option<Point>,
    confirm: bool,
) -> Result<PreviewResult, String> {
    if window.label() != "overlay" {
        return Ok(PreviewResult::None);
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    let result = resolve_preview(
        &window, stamp, drag_id, seat, hold, envelope, origin, pointer, confirm,
    );
    match &result {
        Ok(PreviewResult::Candidate { point, .. }) if !confirm => {
            desktop.edge_marker.show(&window, *point);
            desktop.edge.changed.notify_one();
        }
        _ => desktop.edge_marker.hide(&window),
    }
    result
}

fn resolve_preview(
    window: &WebviewWindow,
    stamp: Stamp,
    drag_id: String,
    seat: Point,
    hold: Point,
    envelope: Envelope,
    origin: Option<Point>,
    pointer: Option<Point>,
    confirm: bool,
) -> Result<PreviewResult, String> {
    if !edge_fixture_available(window.clone()) || !envelope.valid() {
        return Ok(PreviewResult::None);
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    if game_session::blocks_desktop_initiative(app)
        || desktop.capture.is_running()
        || !window.is_visible().unwrap_or(false)
    {
        return Ok(PreviewResult::Lost);
    }
    let (position, bounds) = walk::edge_window(window)?;
    let origin = origin.unwrap_or(position);
    if !bounds.anchor(seat) || !bounds.anchor(hold) || !bounds.origin(origin) {
        return Ok(PreviewResult::None);
    }
    let valid = {
        let state = desktop.window.lock().unwrap();
        state.edge.is_none()
            && can_attach(&state, stamp)
            && state.walk.edge_drag_origin(&drag_id).is_some()
    };
    let mut stored = desktop.edge.preview.lock().unwrap();
    if !valid {
        *stored = None;
        return Ok(PreviewResult::Lost);
    }
    let previous = stored
        .take()
        .filter(|preview| preview.drag_id == drag_id && preview.stamp == stamp);
    if let Some(preview) = previous
        .as_ref()
        .filter(|preview| preview.confirmed && !confirm)
    {
        *stored = Some(preview.clone());
        return Ok(PreviewResult::None);
    }
    let seat = origin.add(seat);
    let selected = select(
        window,
        seat,
        previous.as_ref().map(|value| (value.target, value.contact)),
        envelope,
        pointer,
    )
    .filter(|&(_, contact)| bounds.origin(contact.subtract(hold)));
    if let Some(old) = &previous
        && near(window, old.contact, seat, pointer)
        && selected.is_none_or(|(target, _)| {
            target.identity != old.target.identity || target.token != old.target.token
        })
    {
        // Keep the reservation through the release so a destroyed/occluded target cannot turn
        // an intended window placement into a successful desk move and home change.
        *stored = previous;
        return Ok(PreviewResult::Lost);
    }
    let Some((target, mut contact)) = selected else {
        return Ok(PreviewResult::None);
    };
    if confirm
        && let Some(previous) = &previous
        && previous.target.identity == target.identity
        && previous.target.token == target.token
        && previous.contact.distance(contact) <= 8.0
    {
        let marked = Point {
            x: previous.contact.x,
            y: target.top,
        };
        if target.safe_at(marked.x) && bounds.origin(marked.subtract(hold)) {
            contact = marked;
        }
    }
    let id = uuid::Uuid::new_v4().to_string();
    *stored = Some(Preview {
        id: id.clone(),
        stamp,
        drag_id,
        target,
        contact,
        envelope,
        accepted_at: Instant::now(),
        confirmed: confirm,
    });
    Ok(PreviewResult::Candidate { id, point: contact })
}

#[tauri::command]
pub(super) async fn dismiss_overlay_edge_preview(window: WebviewWindow, drag_id: String) {
    if window.label() != "overlay" {
        return;
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    let mut preview = desktop.edge.preview.lock().unwrap();
    if preview
        .as_ref()
        .is_some_and(|candidate| candidate.drag_id == drag_id)
    {
        *preview = None;
        desktop.edge_marker.hide(&window);
    }
}

#[tauri::command]
pub(super) async fn attach_overlay_edge(
    window: WebviewWindow,
    stamp: Stamp,
    drag_id: String,
    grip: Point,
    hold: Point,
    envelope: Envelope,
    candidate_id: String,
) -> Result<Option<Accepted>, String> {
    if !edge_fixture_available(window.clone()) {
        return Err(UNAVAILABLE.into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    if game_session::blocks_desktop_initiative(app)
        || desktop.capture.is_running()
        || !window.is_visible().unwrap_or(false)
    {
        return Ok(None);
    }
    let (position, bounds) = walk::edge_window(&window)?;
    if !envelope.valid() || !bounds.anchor(grip) || !bounds.anchor(hold) {
        return Ok(None);
    }
    let return_point = |state: &WindowState| {
        if state.edge.is_some() || !can_attach(state, stamp) {
            return None;
        }
        state.walk.edge_drag_origin(&drag_id)
    };
    if return_point(&desktop.window.lock().unwrap()).is_none() {
        return Err(STALE.into());
    }
    let preview = {
        let mut stored = desktop.edge.preview.lock().unwrap();
        if stored.as_ref().is_some_and(|preview| {
            preview.id == candidate_id
                && preview.drag_id == drag_id
                && preview.stamp == stamp
                && preview.envelope == envelope
                && preview.confirmed
                && preview.accepted_at.elapsed() <= Duration::from_secs(3)
        }) {
            stored.take()
        } else {
            None
        }
    };
    let Some(preview) = preview else {
        return Ok(None);
    };
    let Some(target) = sample(&window, preview.target, preview.contact, envelope).clear() else {
        return Ok(None);
    };
    let contact = Point {
        x: target.frame_left + (preview.contact.x - preview.target.frame_left),
        y: target.top,
    };
    if contact.distance(preview.contact) > RELEASE {
        return Ok(None);
    }
    let mut state = desktop.window.lock().unwrap();
    let return_origin = return_point(&state).ok_or(STALE)?;
    let id = uuid::Uuid::new_v4().to_string();
    let Some((lease, accepted)) = Lease::begin(
        id,
        stamp,
        target,
        contact,
        position.add(grip),
        return_origin,
        envelope,
    ) else {
        return Ok(None);
    };
    if !bounds.origin(accepted.contact.subtract(hold)) {
        return Ok(None);
    }
    state.walk.finish_edge_drag();
    state.edge = Some(lease);
    desktop.edge.changed.notify_one();
    Ok(Some(accepted))
}

#[tauri::command]
pub(super) async fn present_overlay_edge(
    window: WebviewWindow,
    id: String,
    frame: u64,
    support: Support,
    offset: Point,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err(UNAVAILABLE.into());
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    let geometry = walk::edge_window(&window).ok();
    let visible = window.is_visible().unwrap_or(false)
        && !desktop.capture.is_running()
        && !game_session::blocks_desktop_initiative(window.app_handle());
    let placement = geometry.and_then(|(position, bounds)| {
        if !bounds.anchor(offset) || !visible {
            return None;
        }
        let mut candidate = desktop
            .window
            .lock()
            .unwrap()
            .edge
            .as_ref()
            .filter(|lease| lease.id == id)?
            .clone();
        if candidate.last_frame.is_none() {
            let contact = candidate.contact();
            let target = sample(&window, candidate.target, contact, candidate.envelope).clear()?;
            if !candidate.follow(target) {
                return None;
            }
        }
        let mut state = desktop.window.lock().unwrap();
        if !current(&state, candidate.stamp) {
            return None;
        }
        let origin = candidate.present(frame, support, offset)?;
        if !bounds.origin(origin) {
            return None;
        }
        let stamp = candidate.stamp;
        let destination = if candidate.obscured { position } else { origin };
        state.edge = Some(candidate);
        Some((position, destination, stamp))
    });
    let Some((position, origin, stamp)) = placement else {
        revoke(&window, &id, true, true).await;
        return Err(STALE.into());
    };
    if origin.distance(position) > 0.3
        && let Err(error) = move_checked(&window, &id, stamp, origin, false).await
    {
        revoke(&window, &id, true, true).await;
        return Err(error);
    }
    Ok(())
}

#[tauri::command]
pub(super) async fn detach_overlay_edge(
    window: WebviewWindow,
    id: String,
    restore: bool,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err(UNAVAILABLE.into());
    }
    let desktop = window.state::<Desktop>();
    let _guard = desktop.edge.serial.lock().await;
    revoke(&window, &id, restore, false).await;
    Ok(())
}

pub(super) async fn run(app: AppHandle) {
    if !cfg!(windows) {
        return;
    }
    let desktop = app.state::<Desktop>();
    loop {
        let changed = desktop.edge.changed.notified();
        let previewing = desktop
            .edge
            .preview
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|candidate| !candidate.confirmed);
        let active = previewing || desktop.window.lock().unwrap().edge.is_some();
        tokio::select! {
            _ = desktop.shutdown.cancelled() => break,
            _ = changed => continue,
            _ = tokio::time::sleep(Duration::from_millis(120)), if active => {},
        }
        let _guard = desktop.edge.serial.lock().await;
        let Ok(window) = overlay_window(&app) else {
            continue;
        };
        let eligible = !game_session::blocks_desktop_initiative(&app)
            && !desktop.capture.is_running()
            && window.is_visible().unwrap_or(false)
            && walk::edge_window(&window).is_ok();
        if previewing {
            let mut preview = desktop.edge.preview.lock().unwrap();
            if preview.as_ref().is_some_and(|candidate| {
                if candidate.confirmed {
                    return false;
                }
                let state = desktop.window.lock().unwrap();
                !eligible
                    || !can_attach(&state, candidate.stamp)
                    || state.walk.edge_drag_origin(&candidate.drag_id).is_none()
            }) {
                *preview = None;
                desktop.edge_marker.hide(&window);
            }
        }
        let target = desktop
            .window
            .lock()
            .unwrap()
            .edge
            .as_ref()
            .map(|lease| (lease.target, lease.contact(), lease.envelope));
        let next = target
            .filter(|_| eligible)
            .map_or(SupportSample::Lost, |(target, contact, envelope)| {
                sample(&window, target, contact, envelope)
            });
        let (id, stamp, goal, lost) = {
            let mut state = desktop.window.lock().unwrap();
            let Some(lease) = state.edge.as_ref() else {
                continue;
            };
            let id = lease.id.clone();
            let stamp = lease.stamp;
            if !lease.waiting_for_first_frame()
                && current(&state, lease.stamp)
                && state.edge.as_mut().unwrap().observe(next)
            {
                (
                    id,
                    stamp,
                    state
                        .edge
                        .as_ref()
                        .filter(|lease| !lease.obscured)
                        .and_then(Lease::settled_origin),
                    false,
                )
            } else {
                (id, stamp, None, true)
            }
        };
        if lost {
            revoke(&window, &id, true, true).await;
        } else if let Some(goal) = goal
            && move_checked(&window, &id, stamp, goal, false)
                .await
                .is_err()
        {
            revoke(&window, &id, true, true).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TARGET: FixtureEdge = FixtureEdge {
        token: 17,
        identity: Some(WindowIdentity {
            handle: 17,
            pid: 18,
            thread: 19,
            birth: 20,
        }),
        frame_left: -1100.0,
        left: -1000.0,
        right: -600.0,
        top: 350.0,
    };
    const STAMP: Stamp = Stamp {
        epoch: 1,
        scene_epoch: 2,
        revision: 3,
    };
    const POINT: Point = Point {
        x: -950.0,
        y: 200.0,
    };
    const SEAT: Point = Point { x: 120.0, y: 134.0 };
    const GRIP: Point = Point { x: 100.0, y: 60.0 };
    const RETURN: Point = Point {
        x: -1100.0,
        y: 380.0,
    };
    const CONTACT: Point = Point {
        x: -830.0,
        y: 350.0,
    };

    #[test]
    fn snaps_inside_safe_segment_in_monitor_logical_coordinates() {
        let (mut lease, accepted) = Lease::begin(
            "first".into(),
            STAMP,
            TARGET,
            CONTACT,
            POINT.add(GRIP),
            RETURN,
            Envelope::default(),
        )
        .unwrap();
        assert_eq!(lease.id, "first");
        assert_eq!(lease.stamp, STAMP);
        assert_eq!(accepted.contact, CONTACT);
        assert_eq!(lease.return_origin(), RETURN);
        assert_eq!(lease.present(1, Support::Grip, GRIP), Some(POINT));
        assert_eq!(
            lease.present(2, Support::Seat, SEAT),
            Some(Point {
                x: -950.0,
                y: 216.0
            })
        );
        assert!(lease.present(3, Support::Grip, GRIP).is_none());
        assert!(lease.present(2, Support::Seat, SEAT).is_none());
        assert!(
            Lease::begin(
                "outside".into(),
                STAMP,
                TARGET,
                Point {
                    x: -1001.0,
                    ..CONTACT
                },
                GRIP,
                RETURN,
                Envelope::default()
            )
            .is_none()
        );
    }

    #[test]
    fn a_single_obscured_probe_holds_the_same_support_without_moving() {
        let (mut lease, _) = Lease::begin(
            "first".into(),
            STAMP,
            TARGET,
            CONTACT,
            POINT.add(GRIP),
            RETURN,
            Envelope::default(),
        )
        .unwrap();
        assert!(
            !lease.observe(SupportSample::Obscured),
            "An unseated handoff must stay clear."
        );
        lease.present(1, Support::Seat, SEAT).unwrap();
        let original = lease.contact();
        assert!(lease.observe(SupportSample::Obscured));
        assert_eq!(lease.contact(), original);
        assert!(lease.obscured);
        assert!(lease.observe(SupportSample::Clear(TARGET)));
        assert!(!lease.obscured);
        assert!(lease.observe(SupportSample::Obscured));
        assert!(!lease.observe(SupportSample::Obscured));
    }

    #[test]
    fn a_lost_or_replaced_window_is_rejected_without_grace() {
        let (mut lease, _) = Lease::begin(
            "first".into(),
            STAMP,
            TARGET,
            CONTACT,
            POINT.add(GRIP),
            RETURN,
            Envelope::default(),
        )
        .unwrap();
        lease.present(1, Support::Seat, SEAT).unwrap();
        assert!(!lease.observe(SupportSample::Lost));
        assert!(!lease.observe(SupportSample::Clear(FixtureEdge {
            token: TARGET.token + 1,
            ..TARGET
        })));
    }

    #[test]
    fn movement_invalidates_a_handoff_until_the_seat_takes_support() {
        let (mut lease, _) = Lease::begin(
            "first".into(),
            STAMP,
            TARGET,
            CONTACT,
            POINT.add(GRIP),
            RETURN,
            Envelope::default(),
        )
        .unwrap();
        let moved = FixtureEdge {
            top: TARGET.top + 10.0,
            ..TARGET
        };
        assert!(lease.present(1, Support::Grip, GRIP).is_some());
        assert!(!lease.follow(moved));
        assert!(lease.present(2, Support::Seat, SEAT).is_some());
        assert!(lease.follow(moved));
    }

    #[test]
    fn follows_movement_and_resize_until_the_saved_support_is_unsafe() {
        let (mut lease, _) = Lease::begin(
            "first".into(),
            STAMP,
            TARGET,
            CONTACT,
            POINT.add(GRIP),
            RETURN,
            Envelope::default(),
        )
        .unwrap();
        lease.present(1, Support::Seat, SEAT).unwrap();
        let small = FixtureEdge {
            frame_left: -1093.0,
            left: -993.0,
            right: -593.0,
            top: 343.0,
            ..TARGET
        };
        assert!(lease.follow(small));
        assert_eq!(
            lease.settled_origin(),
            Some(Point {
                x: -943.0,
                y: 209.0
            })
        );
        assert!(!lease.follow(FixtureEdge { token: 18, ..small }));
        assert!(!lease.follow(FixtureEdge {
            identity: Some(WindowIdentity {
                handle: 17,
                pid: 18,
                thread: 19,
                birth: 21
            }),
            ..small
        }));
        assert!(lease.follow(FixtureEdge {
            top: 260.0,
            right: -550.0,
            ..small
        }));
        assert!(!lease.follow(FixtureEdge {
            right: -824.0,
            ..small
        }));
        assert_eq!(lease.return_origin(), RETURN);
    }
}
