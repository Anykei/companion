use super::{Desktop, Mode, on_ui, overlay_window, walk};
use crate::platform;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};

pub(super) const WINDOW: &str = "utterance";
const VIEW_EVENT: &str = "companion://utterance";
const ACTION_EVENT: &str = "companion://desktop-action";
const DISPOSITION_EVENT: &str = "companion://utterance-disposition";
const WIDTH: f64 = 268.0;
const HEIGHT: f64 = 94.0;
const MARGIN: f64 = 8.0;
const GAP: f64 = 16.0;
const FACE_MARGIN: f64 = 28.0;
const SEEN_LIMIT: usize = 96;

pub(super) const MENU: [(&str, &str); 6] = [
    ("match-victory", "Победа"),
    ("match-defeat", "Поражение"),
    ("match-next", "Следующий матч"),
    ("speech-quiet", "Тишина"),
    ("speech-stop", "Остановить реплику"),
    ("answer-stop", "Остановить ответ"),
];

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Speech,
    Thought,
}

#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Source {
    Match { event_id: String },
    Preview { event_id: String },
    Reply { request_id: String },
    Thought { request_id: String },
}

impl Source {
    fn id(&self) -> &str {
        match self {
            Self::Match { event_id } | Self::Preview { event_id } => event_id,
            Self::Reply { request_id } | Self::Thought { request_id } => request_id,
        }
    }

    fn request_id(&self) -> Option<&str> {
        match self {
            Self::Reply { request_id } | Self::Thought { request_id } => Some(request_id),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Corner {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Utterance {
    utterance_id: String,
    profile_id: String,
    scene_epoch: u64,
    source: Source,
    kind: Kind,
    caption: String,
    ttl_ms: u64,
    voice: bool,
    corner: Option<Corner>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    fn offset(self, x: f64, y: f64) -> Self {
        Self {
            x: self.x + x,
            y: self.y + y,
        }
    }

    fn bounded(self, width: f64, height: f64) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.x >= 0.0
            && self.y >= 0.0
            && self.x <= width
            && self.y <= height
    }
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Anchor {
    profile_id: String,
    scene_epoch: u64,
    speech: Point,
    face: Option<Point>,
    face_bounds: Option<Rect>,
    revision: Option<u64>,
    #[serde(default)]
    carrying: bool,
}

#[derive(Clone, PartialEq, Eq)]
struct Scene {
    profile_id: String,
    epoch: u64,
    look: String,
    framing: String,
}

impl Scene {
    fn snapshot(view: &Value) -> Option<Self> {
        Some(Self {
            profile_id: view["avatar"]["id"].as_str()?.into(),
            epoch: view["animation"]["epoch"].as_u64()?,
            look: view["avatar"]["look"].as_str().unwrap_or_default().into(),
            framing: view["avatar"]["framing"]
                .as_str()
                .unwrap_or_default()
                .into(),
        })
    }

    fn owns(&self, profile: &str, epoch: u64) -> bool {
        self.profile_id == profile && self.epoch == epoch
    }
}

struct Pending {
    utterance: Utterance,
    deadline: Instant,
    reported: bool,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Disposition {
    Painted,
    Rejected,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UtteranceDisposition<'a> {
    utterance_id: &'a str,
    profile_id: &'a str,
    scene_epoch: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<&'a str>,
    disposition: Disposition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Tail {
    Left,
    Right,
    Top,
    Bottom,
}

#[derive(Clone, Serialize)]
struct Render {
    revision: u64,
    kind: Kind,
    caption: String,
    tail: Tail,
}

struct Layout {
    revision: u64,
    tail: Tail,
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
}

#[derive(Default)]
pub(super) struct BubbleState {
    ready: bool,
    pass_through: bool,
    scene: Option<Scene>,
    active_request: Option<String>,
    last_request: Option<String>,
    anchor: Option<Anchor>,
    pending: Option<Pending>,
    layout: Option<Layout>,
    render_revision: u64,
    seen: VecDeque<(String, Scene, Source)>,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.' | b':'))
}

impl Utterance {
    fn validate(&self) -> bool {
        valid_id(&self.utterance_id)
            && valid_id(&self.profile_id)
            && valid_id(self.source.id())
            && (3000..=7000).contains(&self.ttl_ms)
            && !self.voice
            && !self.caption.is_empty()
            && self.caption == self.caption.trim()
            && self.caption.chars().count() <= 80
            && !self.caption.chars().any(|c| {
                c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
            && matches!(
                (&self.source, self.kind),
                (Source::Thought { .. }, Kind::Thought)
                    | (
                        Source::Reply { .. } | Source::Match { .. } | Source::Preview { .. },
                        Kind::Speech
                    )
            )
    }
}

impl BubbleState {
    fn reset(&mut self, anchor_too: bool) {
        self.pending = None;
        self.layout = None;
        if anchor_too {
            self.anchor = None;
        }
    }

    fn remember(&mut self, utterance: &Utterance, scene: Scene) -> bool {
        if self.seen.iter().any(|(id, old_scene, source)| {
            id == &utterance.utterance_id || (old_scene == &scene && source == &utterance.source)
        }) {
            return false;
        }
        if self.seen.len() == SEEN_LIMIT {
            self.seen.pop_front();
        }
        self.seen.push_back((
            utterance.utterance_id.clone(),
            scene,
            utterance.source.clone(),
        ));
        true
    }

    fn accepts_request(&self, source: &Source) -> bool {
        match source {
            Source::Thought { request_id } => self.active_request.as_ref() == Some(request_id),
            Source::Reply { request_id } => self.last_request.as_ref() == Some(request_id),
            _ => self.active_request.is_none(),
        }
    }

    fn accepts_priority(&self, source: &Source) -> bool {
        !(matches!(source, Source::Match { .. } | Source::Preview { .. })
            && self.pending.as_ref().is_some_and(|pending| {
                pending.deadline > Instant::now() && matches!(pending.utterance.source, Source::Reply { .. })
            }))
    }
}

fn hide_view(app: &AppHandle, erase: bool) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let _ = window.hide();
        if erase {
            let _ = app.emit_to(WINDOW, VIEW_EVENT, Option::<Render>::None);
        }
    }
}

pub(super) fn clear(app: &AppHandle) {
    app.state::<Desktop>().utterance.lock().unwrap().reset(true);
    hide_view(app, true);
}

pub(super) fn geometry_changed(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.utterance.lock().unwrap();
    state.anchor = None;
    state.layout = None;
    let pending = state.pending.is_some();
    drop(state);
    if pending { hide_view(app, true); }
}

pub(super) fn scene_changed(app: &AppHandle, snapshot: &Value) {
    let scene = Scene::snapshot(snapshot);
    let active = snapshot["animation"]["requestId"]
        .as_str()
        .filter(|id| valid_id(id));
    let desktop = app.state::<Desktop>();
    let mut state = desktop.utterance.lock().unwrap();
    let changed = state.scene != scene;
    if changed {
        state.reset(true);
        state.scene = scene;
        state.last_request = None;
    }
    state.active_request = active.map(str::to_owned);
    if let Some(active) = active {
        state.last_request = Some(active.into());
    }
    let stale = state.pending.as_ref().is_some_and(|pending| {
        !state.accepts_request(&pending.utterance.source)
            || (snapshot["walk"]["reduced"] == true && pending.utterance.kind == Kind::Thought)
            || (snapshot["walk"]["speech_busy"] == true
                && matches!(pending.utterance.source, Source::Match { .. }))
    });
    if stale {
        state.reset(false);
    }
    drop(state);
    if changed || stale {
        hide_view(app, true);
    }
}

pub(super) fn create(app: &AppHandle) -> tauri::Result<()> {
    if !platform::overlay_support(app).can_observe() {
        return Ok(());
    }
    let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("utterance.html".into()))
        .title("Companion Lab · Реплика")
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(1.0, 1.0)
        .transparent(true)
        .background_color(tauri::webview::Color(0, 0, 0, 0))
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .focused(false)
        .focusable(false)
        .always_on_top(true)
        .visible(false)
        .skip_taskbar(true)
        .disable_drag_drop_handler()
        .build()?;
    #[cfg(any(windows, target_os = "linux"))]
    let _ = window.hide_menu();
    let _ = window.set_visible_on_all_workspaces(true);
    platform::enable_overlay_passthrough(&window)?;
    app.state::<Desktop>()
        .utterance
        .lock()
        .unwrap()
        .pass_through = true;
    Ok(())
}

pub(super) fn menu_action(app: &AppHandle, id: &str) -> bool {
    let action = match id {
        "match-victory" => "victory",
        "match-defeat" => "defeat",
        "match-next" => "next_match",
        "speech-quiet" => "quiet",
        "speech-stop" => "stop_utterance",
        "answer-stop" => "stop_answer",
        "open-reply" if reply_ready(app) => "open_reply",
        "open-reply" => return true,
        _ => return false,
    };
    if matches!(action, "stop_utterance" | "stop_answer" | "quiet") {
        clear_id(app, None);
    }
    let _ = app.emit_to("main", ACTION_EVENT, serde_json::json!({"action": action}));
    true
}

pub(super) fn reply_ready(app: &AppHandle) -> bool {
    app.state::<Desktop>().window.lock().unwrap().overlay.as_ref()
        .is_some_and(|view| view["reply_ready"] == true)
}

pub(super) fn created(app: &AppHandle) -> bool {
    app.state::<Desktop>().utterance.lock().unwrap().pass_through
        && app.get_webview_window(WINDOW).is_some()
}

pub(super) fn available(app: &AppHandle) -> bool {
    let desktop = app.state::<Desktop>();
    let ready = {
        let state = desktop.utterance.lock().unwrap();
        state.ready && state.pass_through
    };
    ready && platform::overlay_support(app).can_observe()
}

fn clear_id(app: &AppHandle, id: Option<&str>) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.utterance.lock().unwrap();
    if id.is_some_and(|id| {
        state
            .pending
            .as_ref()
            .is_none_or(|pending| pending.utterance.utterance_id != id)
    }) {
        return;
    }
    state.reset(false);
    drop(state);
    hide_view(app, true);
}

fn report(app: &AppHandle, utterance: &Utterance, disposition: Disposition) {
    let _ = app.emit_to("main", DISPOSITION_EVENT, UtteranceDisposition {
        utterance_id: &utterance.utterance_id,
        profile_id: &utterance.profile_id,
        scene_epoch: utterance.scene_epoch,
        request_id: utterance.source.request_id(),
        disposition,
    });
}

fn reject_pending(app: &AppHandle, id: Option<&str>) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.utterance.lock().unwrap();
    if id.is_some_and(|id| state.pending.as_ref().is_none_or(|pending| pending.utterance.utterance_id != id)) {
        return;
    }
    let pending = state.pending.take();
    state.layout = None;
    drop(state);
    hide_view(app, true);
    if let Some(pending) = pending.filter(|pending| !pending.reported) {
        report(app, &pending.utterance, Disposition::Rejected);
    }
}

#[tauri::command]
pub(super) fn clear_utterance(
    window: WebviewWindow,
    utterance_id: Option<String>,
) -> Result<(), String> {
    if window.label() != "main" || utterance_id.as_ref().is_some_and(|id| !valid_id(id)) {
        return Err("Команда остановки реплики недоступна.".into());
    }
    clear_id(window.app_handle(), utterance_id.as_deref());
    Ok(())
}

#[tauri::command]
pub(super) fn publish_utterance(
    window: WebviewWindow,
    utterance: Utterance,
) -> Result<bool, String> {
    if window.label() != "main" || !utterance.validate() {
        return Err("Допустима только короткая реплика текущей героини.".into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let (mode, busy, reduced) = {
        let state = desktop.window.lock().unwrap();
        let walk = state.overlay.as_ref().and_then(|view| view.get("walk"));
        (
            state.mode.mode,
            walk.is_some_and(|v| v["speech_busy"] == true),
            walk.is_some_and(|v| v["reduced"] == true),
        )
    };
    if !matches!(mode, Mode::Observe | Mode::Desktop)
        || desktop.capture.is_running()
        || !available(app)
    {
        return Ok(false);
    }
    let mut state = desktop.utterance.lock().unwrap();
    let Some(scene) = state
        .scene
        .clone()
        .filter(|scene| scene.owns(&utterance.profile_id, utterance.scene_epoch))
    else {
        return Ok(false);
    };
    if !state.accepts_request(&utterance.source)
        || !state.accepts_priority(&utterance.source)
        || (reduced && utterance.kind == Kind::Thought)
        || (busy && matches!(utterance.source, Source::Match { .. }))
        || (!matches!(utterance.source, Source::Reply { .. })
            && state.anchor.as_ref().is_some_and(|anchor| anchor.carrying))
        || !state.remember(&utterance, scene)
    {
        return Ok(false);
    }
    let ttl = Duration::from_millis(utterance.ttl_ms);
    let id = utterance.utterance_id.clone();
    state.layout = None;
    state.pending = Some(Pending {
        utterance,
        deadline: Instant::now() + ttl,
        reported: false,
    });
    drop(state);
    hide_view(app, false);
    refresh(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(ttl).await;
        let _ = on_ui(&app, move |app| {
            reject_pending(app, Some(&id));
            Ok(())
        })
        .await;
    });
    Ok(true)
}

#[tauri::command]
pub(super) fn present_utterance_anchor(
    window: WebviewWindow,
    anchor: Anchor,
) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("Опору реплики передаёт только окно героини.".into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let mode = desktop.window.lock().unwrap().mode;
    if !matches!(mode.mode, Mode::Observe | Mode::Desktop)
        || anchor.revision.is_some_and(|revision| revision != mode.revision) {
        return Err("Геометрия окна героини изменилась.".into());
    }
    let Ok(size) = window.inner_size() else {
        return Ok(());
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let (width, height) = (
        f64::from(size.width) / scale + 1.0,
        f64::from(size.height) / scale + 1.0,
    );
    if !anchor.speech.bounded(width, height)
        || anchor
            .face
            .is_some_and(|point| !point.bounded(width, height))
        || anchor.face_bounds.is_some_and(|bounds| !bounds.bounded(width, height))
    {
        return Err("Опора реплики за пределами окна.".into());
    }
    let mut state = desktop.utterance.lock().unwrap();
    if state
        .scene
        .as_ref()
        .is_none_or(|scene| !scene.owns(&anchor.profile_id, anchor.scene_epoch))
    {
        return Err("Сцена героини изменилась.".into());
    }
    if state.anchor.as_ref() == Some(&anchor) {
        return Ok(());
    }
    let carry = anchor.carrying;
    state.anchor = Some(anchor);
    let pending = state.pending.is_some();
    let reply = state.pending.as_ref().is_some_and(|pending| matches!(pending.utterance.source, Source::Reply { .. }));
    drop(state);
    if carry && !reply {
        reject_pending(app, None);
    } else if pending {
        refresh(app);
    }
    Ok(())
}

#[tauri::command]
pub(super) fn utterance_ready(window: WebviewWindow) -> Result<(), String> {
    if window.label() != WINDOW {
        return Err("Окно реплики недоступно.".into());
    }
    window
        .app_handle()
        .state::<Desktop>()
        .utterance
        .lock()
        .unwrap()
        .ready = true;
    Ok(())
}

#[tauri::command]
pub(super) fn utterance_painted(
    window: WebviewWindow,
    revision: u64,
    fits: bool,
) -> Result<(), String> {
    if window.label() != WINDOW {
        return Err("Окно реплики недоступно.".into());
    }
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    let state = desktop.utterance.lock().unwrap();
    let Some(pending) = state
        .pending
        .as_ref()
        .filter(|pending| pending.deadline > Instant::now()) else {
        return Ok(());
    };
    if state
        .layout
        .as_ref()
        .is_none_or(|layout| layout.revision != revision)
    {
        return Ok(());
    }
    let id = pending.utterance.utterance_id.clone();
    drop(state);
    if !fits {
        reject_pending(app, Some(&id));
        return Ok(());
    }
    if let Err(error) = window.show() {
        reject_pending(app, Some(&id));
        return Err(error.to_string());
    }
    let mut state = desktop.utterance.lock().unwrap();
    if let Some(pending) = state.pending.as_mut().filter(|pending| pending.utterance.utterance_id == id && !pending.reported) {
        pending.reported = true;
        let utterance = pending.utterance.clone();
        drop(state);
        report(app, &utterance, Disposition::Painted);
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn bounded(self, width: f64, height: f64) -> bool {
        Point { x: self.x, y: self.y }.bounded(width, height)
            && self.width > 0.0 && self.height > 0.0
            && Point { x: self.x + self.width, y: self.y + self.height }.bounded(width, height)
    }

    fn offset(self, x: f64, y: f64) -> Self {
        Self { x: self.x + x, y: self.y + y, ..self }
    }

    fn overlaps(self, other: Self) -> bool {
        self.x < other.x + other.width
            && self.x + self.width > other.x
            && self.y < other.y + other.height
            && self.y + self.height > other.y
    }

    fn union(self, other: Self) -> Self {
        let x = self.x.min(other.x);
        let y = self.y.min(other.y);
        let right = (self.x + self.width).max(other.x + other.width);
        let bottom = (self.y + self.height).max(other.y + other.height);
        Self { x, y, width: right - x, height: bottom - y }
    }

    fn bubble(origin: Point) -> Self {
        Self {
            x: origin.x,
            y: origin.y,
            width: WIDTH,
            height: HEIGHT,
        }
    }
}

#[derive(Deserialize)]
struct Obstacle {
    monitor: String,
    #[serde(flatten)]
    area: Rect,
}

fn place(
    width: f64,
    height: f64,
    speech: Point,
    protected_area: Rect,
    obstacles: &[Rect],
    previous: Option<Tail>,
    corner: Option<Corner>,
) -> Option<(Point, Tail)> {
    // The entire transparent window bounds the visible background and its
    // rotated tail. Keep a pixel of margin for the final native rounding.
    let protected_area = Rect { x: protected_area.x - 1.0, y: protected_area.y - 1.0,
        width: protected_area.width + 2.0, height: protected_area.height + 2.0 };
    let fits = |(point, _): &(Point, Tail)| {
        let area = Rect::bubble(*point);
        area.x >= MARGIN
            && area.y >= MARGIN
            && area.x + area.width <= width - MARGIN
            && area.y + area.height <= height - MARGIN
            && !area.overlaps(protected_area)
            && obstacles.iter().all(|obstacle| !area.overlaps(*obstacle))
    };
    if let Some(corner) = corner {
        let right = matches!(corner, Corner::TopRight | Corner::BottomRight);
        let bottom = matches!(corner, Corner::BottomLeft | Corner::BottomRight);
        let point = Point {
            x: if right {
                width - WIDTH - MARGIN
            } else {
                MARGIN
            },
            y: if bottom {
                height - HEIGHT - MARGIN
            } else {
                MARGIN
            },
        };
        let x = speech.x - (point.x + WIDTH / 2.0);
        let y = speech.y - (point.y + HEIGHT / 2.0);
        let tail = if x.abs() >= y.abs() {
            if x < 0.0 { Tail::Left } else { Tail::Right }
        } else if y < 0.0 {
            Tail::Top
        } else {
            Tail::Bottom
        };
        return fits(&(point, tail)).then_some((point, tail));
    }
    let candidates = [
        (
            Point {
                x: speech.x.max(protected_area.x + protected_area.width) + GAP,
                y: speech.y - HEIGHT / 2.0,
            },
            Tail::Left,
        ),
        (
            Point {
                x: speech.x.min(protected_area.x) - WIDTH - GAP,
                y: speech.y - HEIGHT / 2.0,
            },
            Tail::Right,
        ),
        (
            Point {
                x: speech.x - WIDTH / 2.0,
                y: speech.y.min(protected_area.y) - HEIGHT - GAP,
            },
            Tail::Bottom,
        ),
        (
            Point {
                x: speech.x - WIDTH / 2.0,
                y: speech.y.max(protected_area.y + protected_area.height) + GAP,
            },
            Tail::Top,
        ),
    ];
    previous
        .and_then(|tail| {
            candidates
                .iter()
                .copied()
                .find(|candidate| candidate.1 == tail && fits(candidate))
        })
        .or_else(|| candidates.into_iter().find(fits))
}

fn fallback_face(face: Point) -> Rect {
    Rect { x: face.x - FACE_MARGIN, y: face.y - FACE_MARGIN,
        width: 2.0 * FACE_MARGIN, height: 2.0 * FACE_MARGIN }
}

pub(super) fn refresh(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let (utterance, anchor, previous) = {
        let state = desktop.utterance.lock().unwrap();
        let Some(pending) = state
            .pending
            .as_ref()
            .filter(|pending| pending.deadline > Instant::now())
        else {
            return;
        };
        let Some(anchor) = state.anchor.as_ref() else {
            return;
        };
        if anchor.carrying && (!matches!(pending.utterance.source, Source::Reply { .. }) || pending.reported) {
            return;
        }
        (
            pending.utterance.clone(),
            anchor.clone(),
            state.layout.as_ref().map(|layout| layout.tail),
        )
    };
    let Some(window) = app.get_webview_window(WINDOW) else {
        reject_pending(app, Some(&utterance.utterance_id));
        return;
    };
    let Ok(overlay) = overlay_window(app) else {
        reject_pending(app, Some(&utterance.utterance_id));
        return;
    };
    let mut protected_area = anchor.face_bounds.unwrap_or_else(|| fallback_face(anchor.face.unwrap_or(anchor.speech)));
    {
        let window_state = desktop.window.lock().unwrap();
        if window_state.mode.mode == Mode::Desktop {
            // The caption passes input through. Keep its tail and body clear of
            // the avatar's interactive region so the application below gets it.
            let Some([x, y, width, height]) = window_state.walk.input_bounds() else { return };
            protected_area = protected_area.union(Rect { x, y, width, height });
        }
    }
    let geometry = overlay
        .current_monitor()
        .ok()
        .flatten()
        .and_then(|monitor| {
            let work = monitor.work_area();
            let scale = monitor.scale_factor();
            if !scale.is_finite()
                || !(0.5..=8.0).contains(&scale)
                || !platform::overlay_support(app).can_observe()
            {
                return None;
            }
            let origin = overlay.outer_position().ok()?;
            let (x, y) = (
                (f64::from(origin.x) - f64::from(work.position.x)) / scale,
                (f64::from(origin.y) - f64::from(work.position.y)) / scale,
            );
            let monitor_id = walk::monitor_id(&monitor);
            let forbidden = {
                let state = desktop.window.lock().unwrap();
                if !matches!(state.mode.mode, Mode::Observe | Mode::Desktop) {
                    return None;
                }
                state
                    .overlay
                    .as_ref()
                    .and_then(|view| view["walk"]["walk_obstacles"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|value| serde_json::from_value::<Obstacle>(value.clone()).ok())
                    .filter(|item| item.monitor == monitor_id)
                    .map(|item| item.area)
                    .collect::<Vec<_>>()
            };
            let (position, tail) = place(
                f64::from(work.size.width) / scale,
                f64::from(work.size.height) / scale,
                anchor.speech.offset(x, y),
                protected_area.offset(x, y),
                &forbidden,
                previous,
                utterance.corner,
            )?;
            let position = PhysicalPosition::new(
                work.position
                    .x
                    .saturating_add((position.x * scale).round() as i32),
                work.position
                    .y
                    .saturating_add((position.y * scale).round() as i32),
            );
            let size = PhysicalSize::new(
                (WIDTH * scale).round() as u32,
                (HEIGHT * scale).round() as u32,
            );
            Some((position, size, tail))
        });
    let Some((position, size, tail)) = geometry else {
        reject_pending(app, Some(&utterance.utterance_id));
        return;
    };
    let mut state = desktop.utterance.lock().unwrap();
    if state.pending.as_ref().is_none_or(|pending| pending.utterance.utterance_id != utterance.utterance_id) {
        return;
    }
    let publish = state
        .layout
        .as_ref()
        .is_none_or(|layout| layout.tail != tail || layout.size != size);
    let moved = state
        .layout
        .as_ref()
        .is_none_or(|layout| layout.position != position);
    if !publish && !moved {
        return;
    }
    let render = if publish {
        state.render_revision = state.render_revision.wrapping_add(1);
        let revision = state.render_revision;
        state.layout = Some(Layout {
            revision,
            tail,
            position,
            size,
        });
        Some(Render {
            revision,
            kind: utterance.kind,
            caption: utterance.caption,
            tail,
        })
    } else {
        if let Some(layout) = state.layout.as_mut() {
            layout.position = position;
        }
        None
    };
    drop(state);
    if moved && window.set_position(position).is_err() || publish && window.set_size(size).is_err()
    {
        reject_pending(app, Some(&utterance.utterance_id));
        return;
    }
    if let Some(render) = render {
        if app.emit_to(WINDOW, VIEW_EVENT, Some(render)).is_err() {
            reject_pending(app, Some(&utterance.utterance_id));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn utterance_value() -> Value {
        json!({"utteranceId":"id-1","profileId":"yoruichi","sceneEpoch":5,
            "source":{"kind":"match","eventId":"e-1"},"kind":"speech",
            "caption":"Какой ход ты бы повторил?","ttlMs":4200,"voice":false})
    }

    #[test]
    fn typed_payload_excludes_private_or_mismatched_metadata() {
        let mut value = utterance_value();
        assert!(
            serde_json::from_value::<Utterance>(value.clone())
                .unwrap()
                .validate()
        );
        value["text"] = json!("whole dialogue");
        assert!(serde_json::from_value::<Utterance>(value).is_err());
        let mut value = utterance_value();
        value["source"]["requestId"] = json!("r-1");
        assert!(serde_json::from_value::<Utterance>(value).is_err());
        let mut value = utterance_value();
        value["kind"] = json!("thought");
        assert!(
            !serde_json::from_value::<Utterance>(value)
                .unwrap()
                .validate()
        );
        let mut value = utterance_value();
        value["caption"] = json!("А".repeat(81));
        assert!(
            !serde_json::from_value::<Utterance>(value)
                .unwrap()
                .validate()
        );
    }

    #[test]
    fn duplicate_source_survives_hiding_and_uses_a_bounded_history() {
        let scene = Scene {
            profile_id: "yoruichi".into(),
            epoch: 5,
            look: "storm".into(),
            framing: "full".into(),
        };
        let mut first: Utterance = serde_json::from_value(utterance_value()).unwrap();
        let mut state = BubbleState::default();
        assert!(state.remember(&first, scene.clone()));
        state.reset(true);
        first.utterance_id = "new-id".into();
        assert!(!state.remember(&first, scene.clone()));
        first.source = Source::Match {
            event_id: "e-2".into(),
        };
        assert!(state.remember(&first, scene));
    }

    #[test]
    fn placement_avoids_face_edges_and_restricted_corner() {
        let speech = Point { x: 900.0, y: 170.0 };
        let face = fallback_face(speech);
        let (point, tail) = place(1000.0, 700.0, speech, face, &[], None, None).unwrap();
        assert_eq!(tail, Tail::Right);
        assert!(point.x + WIDTH < speech.x - FACE_MARGIN);
        let obstacle = Rect {
            x: 0.0,
            y: 0.0,
            width: 300.0,
            height: 110.0,
        };
        assert!(
            place(
                1000.0,
                700.0,
                speech,
                face,
                &[obstacle],
                None,
                Some(Corner::TopLeft)
            )
            .is_none()
        );
        assert!(place(200.0, 180.0, speech, face, &[], None, None).is_none());
    }

    #[test]
    fn enlarged_face_bounds_protect_cheek_and_tail() {
        let speech = Point { x: 615.0, y: 490.0 };
        let face = Rect { x: 495.0, y: 350.0, width: 220.0, height: 190.0 };
        let (point, tail) = place(1300.0, 820.0, speech, face, &[], None, None).unwrap();
        assert_eq!(tail, Tail::Left);
        assert!(point.x > face.x + face.width);
        assert!(!Rect::bubble(point).overlaps(face));
    }

    #[test]
    fn desktop_caption_tail_is_outside_the_live_input_bounds() {
        let speech = Point { x: 620.0, y: 430.0 };
        let face = Rect { x: 560.0, y: 342.0, width: 125.0, height: 110.0 };
        let silhouette = Rect { x: 496.0, y: 315.0, width: 241.0, height: 370.0 };
        let (passive, _) = place(1280.0, 900.0, speech, face, &[], None, None).unwrap();
        assert!(Rect::bubble(passive).overlaps(silhouette));
        let (desktop, tail) = place(1280.0, 900.0, speech, face.union(silhouette), &[], None, None).unwrap();
        assert_eq!(tail, Tail::Left);
        assert!(!Rect::bubble(desktop).overlaps(silhouette));
    }

    #[test]
    fn initiative_cannot_replace_a_live_reply() {
        let mut reply: Utterance = serde_json::from_value(utterance_value()).unwrap();
        reply.source = Source::Reply { request_id: "r-1".into() };
        let mut state = BubbleState { pending: Some(Pending {
            utterance: reply, deadline: Instant::now() + Duration::from_secs(3), reported: true,
        }), ..Default::default() };
        let initiative = Source::Match { event_id: "e-1".into() };
        assert!(!state.accepts_priority(&initiative));
        state.pending.as_mut().unwrap().deadline = Instant::now();
        assert!(state.accepts_priority(&initiative));
    }
}
