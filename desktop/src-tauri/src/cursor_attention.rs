use super::{Desktop, Mode, WindowState, game_session, overlay_window, walk};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tokio::sync::Notify;

const EVENT: &str = "companion://cursor-attention";
const FAR: Duration = Duration::from_millis(250);
const NEAR: Duration = Duration::from_millis(84);
const DWELL: Duration = Duration::from_millis(180);
const COOLDOWN: Duration = Duration::from_secs(4);

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
enum Direction {
    Left,
    Right,
    Up,
    Down,
}

#[derive(Default)]
struct Tracker {
    near: bool,
    stable: Option<(Direction, Instant)>,
    last_sector: Option<Direction>,
    last_look: Option<Instant>,
    last_sample: Option<Instant>,
}

impl Tracker {
    fn sample(&mut self, now: Instant, delta: Option<(f64, f64)>, scale: f64) -> Option<Direction> {
        if self.last_sample.replace(now).is_some_and(|last| now.duration_since(last) > Duration::from_millis(400)) {
            self.stable = None;
        }
        let Some((x, y)) = delta else {
            self.leave();
            return None;
        };
        let distance = x.hypot(y);
        if distance > (if self.near { 230.0 } else { 180.0 }) * scale {
            self.leave();
            return None;
        }
        self.near = true;
        if distance < 16.0 * scale {
            self.stable = None;
            return None;
        }
        let horizontal = if x < 0.0 { Direction::Left } else { Direction::Right };
        let vertical = if y < 0.0 { Direction::Up } else { Direction::Down };
        let dominant = if x.abs() >= y.abs() { horizontal } else { vertical };
        let direction = if (x.abs() - y.abs()).abs() < 18.0 * scale {
            self.stable.map(|(direction, _)| direction).or(self.last_sector)
                .filter(|previous| *previous == horizontal || *previous == vertical)
                .unwrap_or(dominant)
        } else {
            dominant
        };
        let Some((current, since)) = self.stable else {
            self.stable = Some((direction, now));
            return None;
        };
        if current != direction {
            self.stable = Some((direction, now));
            return None;
        }
        if now.duration_since(since) < DWELL || self.last_sector == Some(direction)
            || self.last_look.is_some_and(|last| now.duration_since(last) < COOLDOWN)
        {
            return None;
        }
        self.last_sector = Some(direction);
        self.last_look = Some(now);
        Some(direction)
    }

    fn leave(&mut self) {
        self.near = false;
        self.stable = None;
        self.last_sector = None;
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AttentionRequest {
    generation: u64,
    scene_epoch: u64,
    revision: u64,
    face: Option<Face>,
    scale: Option<f64>,
    #[serde(default)]
    suspended: bool,
    #[serde(default)]
    track_sector: bool,
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Face {
    x: f64,
    y: f64,
}

#[derive(Clone)]
struct Lease {
    request: AttentionRequest,
    geometry: walk::AttentionGeometry,
    scale: f64,
}

#[derive(Default)]
struct AttentionData {
    lease: Option<Lease>,
    generation: u64,
    revision: u64,
    scene_epoch: u64,
    tracker: Tracker,
    sector: Option<Direction>,
    polls: u64,
    looks: u64,
}

impl AttentionData {
    fn matches_request(&self, request: AttentionRequest) -> bool {
        self.generation == request.generation
            && self.revision == request.revision
            && self.scene_epoch == request.scene_epoch
    }
}

#[derive(Default)]
pub(super) struct Attention {
    data: Mutex<AttentionData>,
    wake: Notify,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct Notice {
    direction: Option<Direction>,
    sector: bool,
    generation: u64,
    scene_epoch: u64,
    revision: u64,
}

#[derive(Serialize)]
pub(super) struct AttentionDiagnostics {
    supported: bool,
    active: bool,
    polls: u64,
    looks: u64,
}

pub(super) fn diagnostics(app: &AppHandle) -> AttentionDiagnostics {
    let desktop = app.state::<Desktop>();
    let (lease, polls, looks) = {
        let data = desktop.attention.data.lock().unwrap();
        (data.lease.clone(), data.polls, data.looks)
    };
    AttentionDiagnostics {
        supported: cfg!(windows) && platform_support(app),
        active: lease.is_some_and(|lease| !lease.request.suspended && authorized(app, &desktop, lease.request)),
        polls,
        looks,
    }
}

fn platform_support(app: &AppHandle) -> bool {
    crate::platform::selective_overlay_input(app)
}

fn profile_allows_attention(snapshot: &Value, scene_epoch: u64) -> bool {
    let walk = &snapshot["walk"];
    snapshot["animation"]["epoch"].as_u64().unwrap_or(0) == scene_epoch
        && walk["attention"] == true
        && matches!(walk["initiative"].as_str(), Some("rare" | "event"))
        && walk["busy"] != true
        && walk["reduced"] != true
        && walk["quiet"] != true
}

fn matches_scene(state: &WindowState, request: AttentionRequest) -> bool {
    state.mode.mode == Mode::Desktop && state.mode.interactive && state.mode.revision == request.revision
        && state.overlay.as_ref().is_some_and(|snapshot| {
            snapshot["animation"]["epoch"].as_u64().unwrap_or(0) == request.scene_epoch
        })
}

fn authorized(app: &AppHandle, desktop: &Desktop, request: AttentionRequest) -> bool {
    if desktop.shutdown.is_cancelled() || desktop.capture.is_running()
        || game_session::blocks_desktop_initiative(app)
    {
        return false;
    }
    let state = desktop.window.lock().unwrap();
    matches_scene(&state, request) && state.overlay_ready
        && !state.input_locked && !state.surface.kind.is_open()
        && !state.walk.motion_active()
        && state.overlay.as_ref().is_some_and(|snapshot| profile_allows_attention(snapshot, request.scene_epoch))
}

#[tauri::command]
pub(super) fn set_cursor_attention(window: WebviewWindow, request: AttentionRequest) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("Внимание к курсору доступно только оверлею.".into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let lease = if let Some(face) = request.face {
        // The Vue state can arrive just before the native settings surface closes.
        // Keep the request for this scene. The polling loop checks full authorization.
        if !cfg!(windows) || !platform_support(app) || !matches_scene(&desktop.window.lock().unwrap(), request) {
            None
        } else {
            let Some(scale) = request.scale.filter(|scale| (0.25..=3.0).contains(scale)) else {
                return Err("Неверный масштаб внимания к курсору.".into());
            };
            let geometry = walk::attention_geometry(&window)?;
            if !geometry.contains_face(face.x, face.y) {
                return Err("Точка лица находится вне окна героини.".into());
            }
            Some(Lease { request, geometry, scale: scale.clamp(0.75, 1.5) })
        }
    } else {
        None
    };
    let attention = &desktop.attention;
    {
        let mut data = attention.data.lock().unwrap();
        if request.generation <= data.generation {
            return Ok(());
        }
        if request.revision != data.revision || request.scene_epoch != data.scene_epoch || request.face.is_none() {
            data.tracker.leave();
            data.sector = None;
        } else if request.suspended {
            data.tracker.stable = None;
            data.sector = None;
        }
        data.generation = request.generation;
        data.revision = request.revision;
        data.scene_epoch = request.scene_epoch;
        data.lease = lease;
    }
    attention.wake.notify_one();
    Ok(())
}

pub(super) async fn run(app: AppHandle) {
    if !cfg!(windows) {
        return;
    }
    let desktop = app.state::<Desktop>();
    let attention = &desktop.attention;
    let mut next = Instant::now();
    loop {
        let notified = attention.wake.notified();
        let lease = attention.data.lock().unwrap().lease.clone();
        let Some(lease) = lease.filter(|lease| !lease.request.suspended) else {
            tokio::select! {
                _ = notified => continue,
                _ = desktop.shutdown.cancelled() => break,
            }
        };
        tokio::select! {
            _ = notified => continue,
            _ = desktop.shutdown.cancelled() => break,
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(next)) => {}
        }
        let request = lease.request;
        if !authorized(&app, &desktop, request)
            || !attention.data.lock().unwrap().matches_request(request)
        {
            next = Instant::now() + FAR;
            continue;
        }
        #[cfg(windows)]
        if !crate::platform::input_desktop() {
            attention.data.lock().unwrap().tracker.stable = None;
            next = Instant::now() + FAR;
            continue;
        }
        let Ok(window) = overlay_window(&app) else { break };
        let Some(face) = request.face else { continue };
        let delta = lease.geometry.cursor_delta(&window, face.x, face.y);
        let now = Instant::now();
        if !authorized(&app, &desktop, request) {
            next = now + FAR;
            continue;
        }
        let (direction, sector) = {
            let mut data = attention.data.lock().unwrap();
            if !data.matches_request(request) {
                next = now + NEAR;
                continue;
            }
            data.polls += 1;
            let direction = data.tracker.sample(now, delta, lease.scale);
            next = now + if data.tracker.near { NEAR } else { FAR };
            let sector = request.track_sector.then(|| data.tracker.stable.map(|(direction, _)| direction)).flatten();
            let changed = (data.sector != sector).then_some(sector);
            data.sector = sector;
            (direction, changed.filter(|_| request.track_sector))
        };
        if let Some(sector) = sector.filter(|_| authorized(&app, &desktop, request)
            && attention.data.lock().unwrap().matches_request(request)) {
            let _ = app.emit_to("overlay", EVENT, Notice {
                direction: sector,
                sector: true,
                generation: request.generation,
                scene_epoch: request.scene_epoch,
                revision: request.revision,
            });
        }
        if let Some(direction) = direction.filter(|_| authorized(&app, &desktop, request)) {
            let mut data = attention.data.lock().unwrap();
            if !data.matches_request(request) {
                continue;
            }
            data.looks += 1;
            drop(data);
            let _ = app.emit_to("overlay", EVENT, Notice {
                direction: Some(direction),
                sector: false,
                generation: request.generation,
                scene_epoch: request.scene_epoch,
                revision: request.revision,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(start: Instant, ms: u64) -> Instant {
        start + Duration::from_millis(ms)
    }

    #[test]
    fn disabled_initiative_overrules_a_previous_attention_setting() {
        let mut snapshot = serde_json::json!({
            "animation": { "epoch": 17 },
            "walk": { "attention": true, "initiative": "rare" }
        });
        assert!(profile_allows_attention(&snapshot, 17));
        snapshot["walk"]["initiative"] = serde_json::json!("off");
        assert!(!profile_allows_attention(&snapshot, 17));
        snapshot["walk"]["initiative"] = serde_json::json!("event");
        assert!(profile_allows_attention(&snapshot, 17));
        assert!(!profile_allows_attention(&snapshot, 18));
        snapshot["walk"]["busy"] = serde_json::json!(true);
        assert!(!profile_allows_attention(&snapshot, 17));
    }

    #[test]
    fn a_revocation_or_scene_change_rejects_an_in_flight_poll() {
        let request = AttentionRequest {
            generation: 1, scene_epoch: 17, revision: 3, face: None, scale: None,
            suspended: false, track_sector: false,
        };
        let mut data = AttentionData { generation: 1, scene_epoch: 17, revision: 3, ..Default::default() };
        assert!(data.matches_request(request));
        data.generation = 2;
        assert!(!data.matches_request(request));
        data.generation = 1;
        data.scene_epoch = 18;
        assert!(!data.matches_request(request));
        data.scene_epoch = 17;
        data.revision = 4;
        assert!(!data.matches_request(request));
    }

    #[test]
    fn dwell_and_range_reject_a_flyby_and_stationary_cursor_never_repeats() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        assert_eq!(tracker.sample(start, Some((171.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 84), Some((160.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 100), Some((260.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 400), Some((180.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 520), Some((195.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 590), Some((210.0, 0.0)), 1.0), Some(Direction::Right));
        assert_eq!(tracker.sample(at(start, 30_000), Some((210.0, 0.0)), 1.0), None);
    }

    #[test]
    fn a_stable_sector_change_or_return_rearms_after_cooldown() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        tracker.sample(start, Some((100.0, 0.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 180), Some((100.0, 0.0)), 1.0), Some(Direction::Right));
        tracker.sample(at(start, 500), Some((95.0, 100.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 4500), Some((89.0, 101.0)), 1.0), None);
        tracker.sample(at(start, 4900), Some((10.0, 110.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 4984), Some((10.0, 110.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 5140), Some((10.0, 110.0)), 1.0), Some(Direction::Down));
        tracker.sample(at(start, 5300), None, 1.0);
        tracker.sample(at(start, 9200), Some((0.0, 100.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 9400), Some((0.0, 100.0)), 1.0), Some(Direction::Down));
        tracker.sample(at(start, 9700), Some((-80.0, 0.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 10000), Some((-80.0, 0.0)), 1.0), None);
    }

    #[test]
    fn a_gap_requires_new_continuous_samples() {
        let start = Instant::now();
        let mut tracker = Tracker::default();
        tracker.sample(start, Some((-100.0, 0.0)), 1.0);
        assert_eq!(tracker.sample(at(start, 490), Some((-100.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 574), Some((-100.0, 0.0)), 1.0), None);
        assert_eq!(tracker.sample(at(start, 690), Some((-100.0, 0.0)), 1.0), Some(Direction::Left));
    }
}
