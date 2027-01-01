use super::{Desktop, Mode, WindowState, edge_attachment, game_session, overlay_window, set_mode, utterance};
use super::surface::Kind as SurfaceKind;
use crate::platform;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, time::{Duration, Instant}};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow, window::Monitor};

const WALK_EVENT: &str = "companion://walk";
const NOT_DESKTOP: &str = "Перемещение доступно в режиме «Рабочий стол».";
const STALE: &str = "Положение героини или текущая сцена изменились.";
const UNSUPPORTED: &str = "В этом сеансе недоступен нативный ввод по силуэту.";
const STALE_AFTER: Duration = Duration::from_millis(900);
const GAME_BUSY: &str = "Прогулка доступна после остановки игровой сессии.";

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Point {
    x: f64,
    y: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize, Serialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn right(self) -> f64 {
        self.x + self.width
    }

    fn bottom(self) -> f64 {
        self.y + self.height
    }

    fn contains(self, inner: Self) -> bool {
        let tolerance = 0.001;
        inner.x >= self.x - tolerance
            && inner.y >= self.y - tolerance
            && inner.right() <= self.right() + tolerance
            && inner.bottom() <= self.bottom() + tolerance
    }

    fn overlaps(self, other: Self) -> bool {
        self.x < other.right()
            && self.right() > other.x
            && self.y < other.bottom()
            && self.bottom() > other.y
    }

    fn translated(self, origin: Point) -> Self {
        Self {
            x: self.x + origin.x,
            y: self.y + origin.y,
            ..self
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
struct Size {
    width: f64,
    height: f64,
}

#[derive(Clone, Debug, PartialEq)]
struct Display {
    monitor: String,
    x: i32,
    y: i32,
    scale: f64,
    work: Rect,
    size: Size,
}

impl Display {
    fn logical(&self, x: f64, y: f64) -> Point {
        Point {
            x: (x - f64::from(self.x)) / self.scale,
            y: (y - f64::from(self.y)) / self.scale,
        }
    }

    fn position(&self, point: Point) -> PhysicalPosition<i32> {
        let x = f64::from(self.x) + point.x * self.scale;
        let y = f64::from(self.y) + point.y * self.scale;
        PhysicalPosition::new(x.round() as i32, y.round() as i32)
    }

    fn window_at(&self, point: Point) -> Rect {
        Rect {
            x: point.x,
            y: point.y,
            width: self.size.width,
            height: self.size.height,
        }
    }
}

#[derive(Serialize)]
pub(super) struct Space {
    epoch: u64,
    monitor: String,
    monitors: Vec<String>,
    scale: f64,
    work: Rect,
    work_origin: Point,
    origin: Point,
    size: Size,
    cursor: Option<Point>,
    interactive: bool,
    walk_admitted_looks: Vec<&'static str>,
    walk_sources: BTreeMap<&'static str, &'static str>,
}

pub(super) fn monitor_id(monitor: &Monitor) -> String {
    monitor
        .name()
        .filter(|name| !name.is_empty())
        .cloned()
        .unwrap_or_else(|| format!("monitor-{}-{}", monitor.position().x, monitor.position().y))
        .chars()
        .take(120)
        .collect()
}

fn display(window: &WebviewWindow) -> Result<(Display, Point), String> {
    if platform::wayland() {
        return Err(UNSUPPORTED.into());
    }
    let monitor = window
        .current_monitor()
        .map_err(|error| error.to_string())?
        .ok_or("Не удалось определить рабочую область монитора.")?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    if !scale.is_finite() || !(0.5..=8.0).contains(&scale) {
        return Err("Не удалось определить масштаб монитора.".into());
    }
    let size = window.outer_size().map_err(|error| error.to_string())?;
    let position = window.outer_position().map_err(|error| error.to_string())?;
    let info = Display {
        monitor: monitor_id(&monitor),
        x: area.position.x,
        y: area.position.y,
        scale,
        work: Rect {
            x: 0.0,
            y: 0.0,
            width: f64::from(area.size.width) / scale,
            height: f64::from(area.size.height) / scale,
        },
        size: Size {
            width: f64::from(size.width) / scale,
            height: f64::from(size.height) / scale,
        },
    };
    let origin = info.logical(position.x.into(), position.y.into());
    Ok((info, origin))
}

pub(super) fn lower_corner(window: &WebviewWindow, preferred: Option<&str>) -> Result<(), String> {
    let monitor = preferred
        .and_then(|id| {
            window
                .available_monitors()
                .ok()?
                .into_iter()
                .find(|monitor| monitor_id(monitor) == id)
        })
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten())
        .ok_or("Не удалось определить рабочую область монитора.")?;
    let work = monitor.work_area();
    let factor = window.scale_factor().map_err(|error| error.to_string())?;
    let size = window.outer_size().map_err(|error| error.to_string())?;
    let scale = monitor.scale_factor();
    let extent = |pixels: u32, margin: f64| ((f64::from(pixels) / factor + margin) * scale).ceil() as u32;
    // Reserve room only during the initial placement. Opening a control never
    // adjusts the avatar, and saved pins and drag anchors remain authoritative.
    let bottom = if cfg!(windows) && extent(size.height, 64.0) <= work.size.height { 64.0 } else { 20.0 };
    let x =
        i64::from(work.position.x) + i64::from(work.size.width.saturating_sub(extent(size.width, 20.0)));
    let y = i64::from(work.position.y)
        + i64::from(work.size.height.saturating_sub(extent(size.height, bottom)));
    window
        .set_position(PhysicalPosition::new(x as i32, y as i32))
        .map_err(|error| error.to_string())
}

pub(super) fn choose_pin_monitor(window: &WebviewWindow, preferred: &str) {
    let active = window.current_monitor().ok().flatten();
    if active.is_some_and(|monitor| monitor_id(&monitor) == preferred) {
        return;
    }
    if window.available_monitors().is_ok_and(|monitors| monitors.iter().any(|monitor| monitor_id(monitor) == preferred)) {
        let _ = lower_corner(window, Some(preferred));
    }
}

fn cursor(window: &WebviewWindow, monitor: &Display) -> Option<Point> {
    window
        .cursor_position()
        .ok()
        .map(|p| monitor.logical(p.x, p.y))
}

#[derive(Clone)]
pub(super) struct AttentionGeometry {
    display: Display,
}

pub(super) fn attention_geometry(window: &WebviewWindow) -> Result<AttentionGeometry, String> {
    let (display, _) = display(window)?;
    Ok(AttentionGeometry { display })
}

impl AttentionGeometry {
    pub(super) fn contains_face(&self, x: f64, y: f64) -> bool {
        (0.0..=self.display.size.width).contains(&x)
            && (0.0..=self.display.size.height).contains(&y)
    }

    pub(super) fn cursor_delta(&self, window: &WebviewWindow, x: f64, y: f64) -> Option<(f64, f64)> {
        if (window.scale_factor().ok()? - self.display.scale).abs() > 0.001 {
            return None;
        }
        let pointer = cursor(window, &self.display)?;
        if !(self.display.work.x..self.display.work.right()).contains(&pointer.x)
            || !(self.display.work.y..self.display.work.bottom()).contains(&pointer.y)
        {
            return None;
        }
        let origin = window.outer_position().ok()?;
        let origin = self.display.logical(origin.x.into(), origin.y.into());
        Some((pointer.x - origin.x - x, pointer.y - origin.y - y))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum MotionKind {
    Walk,
    Drag,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Limits {
    min_x: f64,
    max_x: f64,
}

struct Motion {
    id: String,
    kind: MotionKind,
    display: Display,
    line_y: f64,
    limits: Option<Limits>,
    last_frame: Option<u64>,
    last_update: Instant,
    start_origin: Point,
    last_origin: Point,
}

#[derive(Default)]
pub(super) struct WalkState {
    epoch: u64,
    active: Option<Motion>,
    display: Option<Display>,
    display_changed: bool,
    cursor_mask: Option<Vec<[i32; 4]>>,
    last_mask_frame: Option<u64>,
    last_drag: Option<(String, Display, Point, Instant)>,
    last_pose: Option<(String, Display, Point)>,
    restored: bool,
}

impl WalkState {
    pub(super) fn edge_epoch(&self, epoch: u64) -> bool {
        self.epoch == epoch
    }

    pub(super) fn edge_drag_origin(&self, id: &str) -> Option<edge_attachment::Point> {
        let route = self.active.as_ref().filter(|route| {
            route.kind == MotionKind::Drag && route.id == id && route.last_frame.is_some()
                && route.last_update.elapsed() <= STALE_AFTER
        })?;
        Some(edge_attachment::Point { x: route.start_origin.x, y: route.start_origin.y })
    }

    pub(super) fn finish_edge_drag(&mut self) {
        self.active = None;
        self.last_drag = None;
    }

    pub(super) fn motion_active(&self) -> bool {
        self.active.is_some()
    }

    pub(super) fn dragging(&self) -> bool {
        self.active.as_ref().is_some_and(|route| route.kind == MotionKind::Drag)
    }

    pub(super) fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.active = None;
        self.cursor_mask = None;
        self.last_mask_frame = None;
        self.last_drag = None;
    }

    pub(super) fn scene_changed(&mut self) {
        self.invalidate();
        self.display = None;
        self.display_changed = false;
        self.restored = false;
    }

    pub(super) fn mask_ready(&self) -> bool {
        self.cursor_mask
            .as_ref()
            .is_some_and(|mask| !mask.is_empty())
    }

    pub(super) fn input_bounds(&self) -> Option<[f64; 4]> {
        let mask = self.cursor_mask.as_deref().filter(|mask| !mask.is_empty())?;
        let rect = visible_bounds(mask, self.display.as_ref()?.size);
        Some([rect.x, rect.y, rect.width, rect.height])
    }

    pub(super) fn can_pin(&self) -> bool {
        self.last_pose.is_some()
    }

    fn refresh(&mut self, display: &Display) {
        if self.display.as_ref() != Some(display) {
            self.invalidate();
            if self.last_pose.as_ref().is_some_and(|(_, measured, _)| measured != display) {
                self.last_pose = None;
            }
            self.display_changed |= self.display.is_some();
            self.display = Some(display.clone());
        }
    }

    fn take_display_change(&mut self) -> bool {
        std::mem::take(&mut self.display_changed)
    }
}

pub(super) struct EdgeBounds(Display);

impl EdgeBounds {
    pub(super) fn anchor(&self, point: edge_attachment::Point) -> bool {
        offset_fits(Point { x: point.x, y: point.y }, self.0.size)
    }

    pub(super) fn origin(&self, point: edge_attachment::Point) -> bool {
        self.0.work.contains(self.0.window_at(Point { x: point.x, y: point.y }))
    }
}

pub(super) fn edge_window(window: &WebviewWindow) -> Result<(edge_attachment::Point, EdgeBounds), String> {
    let (display, origin) = display(window)?;
    let desktop = window.state::<Desktop>();
    desktop.window.lock().unwrap().walk.refresh(&display);
    Ok((edge_attachment::Point { x: origin.x, y: origin.y }, EdgeBounds(display)))
}

pub(super) fn move_edge(window: &WebviewWindow, origin: edge_attachment::Point, restore: bool) -> Result<(), String> {
    let (display, current) = display(window)?;
    let mut origin = Point { x: origin.x, y: origin.y };
    if restore {
        origin.x = origin.x.clamp(0.0, (display.work.width - display.size.width).max(0.0));
        origin.y = origin.y.clamp(0.0, (display.work.height - display.size.height).max(0.0));
    } else if !display.work.contains(display.window_at(origin)) {
        return Err(STALE.into());
    }
    if display.position(origin) != display.position(current) || !window.is_visible().unwrap_or(false) {
        window.set_position(display.position(origin)).map_err(|error| error.to_string())?;
        utterance::refresh(window.app_handle());
    }
    Ok(())
}

fn style(state: &Value) -> [&Value; 6] {
    [
        &state["avatar"]["id"],
        &state["avatar"]["look"],
        &state["avatar"]["framing"],
        &state["avatar"]["motion"],
        &state["scale"],
        &state["animation"]["epoch"],
    ]
}

pub(super) fn accept_snapshot(walk: &mut WalkState, old: Option<&Value>, new: &Value) -> bool {
    if old.is_none_or(|old| style(old) != style(new)) {
        walk.invalidate();
        if old.is_none_or(|old| style(old)[..5] != style(new)[..5]) {
            walk.last_pose = None;
        }
        return true;
    }
    if let Some(route) = &walk.active {
        if !permits(new, route.kind)
            || (route.kind == MotionKind::Walk
                && old.is_some_and(|old| {
                    old["walk"]["walk_obstacles"] != new["walk"]["walk_obstacles"]
                }))
        {
            walk.active = None;
        }
    }
    false
}

fn permits(style: &Value, kind: MotionKind) -> bool {
    let options = &style["walk"];
    match kind {
        MotionKind::Walk => {
            style["avatar"]["id"] == "yoruichi"
                && style["avatar"]["look"].as_str().is_some_and(|look| admitted_walks().any(|entry| entry == look))
                && style["avatar"]["framing"] == "full"
                && style["avatar"]["motion"] == true
                && options["walk_auto"] == true
                && matches!(options["initiative"].as_str(), Some("rare" | "event"))
                && options["busy"] == false
                && options["reduced"] == false
                && options["quiet"] != true
                && options["walk_pinned"] == false
        }
        MotionKind::Drag => options["overlay_drag"] == true && options["speech_busy"] != true,
    }
}

fn permits_surface(surface: SurfaceKind, kind: MotionKind) -> bool {
    surface == SurfaceKind::Closed || kind == MotionKind::Drag && surface == SurfaceKind::Actions
}

fn admitted_walks() -> impl Iterator<Item = &'static str> {
    walk_sources().map(|(look, _)| look)
}

fn walk_sources() -> impl Iterator<Item = (&'static str, &'static str)> {
    env!("COMPANION_ADMITTED_WALKS").split(',').filter_map(|entry| entry.split_once(':'))
}

#[derive(Deserialize)]
struct Obstacle {
    monitor: String,
    #[serde(flatten)]
    area: Rect,
}

pub(super) fn exclusions(style: &Value, monitor: &str) -> Vec<[f64; 4]> {
    style["walk"]["walk_obstacles"].as_array().into_iter().flatten()
        .filter_map(|value| serde_json::from_value::<Obstacle>(value.clone()).ok())
        .filter(|obstacle| obstacle.monitor == monitor)
        .map(|Obstacle { area, .. }| [area.x, area.y, area.width, area.height])
        .collect()
}

fn clear_path(style: &Value, display: &Display, bounds: Rect) -> bool {
    let Some(obstacles) = style["walk"]["walk_obstacles"].as_array() else {
        return false;
    };
    obstacles.iter().all(|value| {
        serde_json::from_value::<Obstacle>(value.clone()).is_ok_and(|obstacle| {
            obstacle.monitor != display.monitor || !bounds.overlaps(obstacle.area)
        })
    })
}

fn visible_bounds(mask: &[[i32; 4]], size: Size) -> Rect {
    if mask.is_empty() {
        return Rect {
            x: 0.0,
            y: 0.0,
            width: size.width,
            height: size.height,
        };
    }
    let left = mask.iter().map(|r| r[0]).min().unwrap();
    let top = mask.iter().map(|r| r[1]).min().unwrap();
    let right = mask.iter().map(|r| r[0] + r[2]).max().unwrap();
    let bottom = mask.iter().map(|r| r[1] + r[3]).max().unwrap();
    Rect {
        x: left.into(),
        y: top.into(),
        width: (right - left).into(),
        height: (bottom - top).into(),
    }
}

fn path_bounds(bounds: Rect, a: Point, b: Point) -> Rect {
    Rect {
        x: bounds.x + a.x.min(b.x),
        y: bounds.y + a.y.min(b.y),
        width: bounds.width + (a.x - b.x).abs(),
        height: bounds.height + (a.y - b.y).abs(),
    }
}

fn valid_mask(mask: &[[i32; 4]], size: Size) -> bool {
    mask.len() <= 8192
        && mask.iter().all(|&[x, y, w, h]| {
            x >= 0
                && y >= 0
                && w > 0
                && h > 0
                && x.checked_add(w)
                    .is_some_and(|right| f64::from(right) <= size.width + 0.01)
                && y.checked_add(h)
                    .is_some_and(|bottom| f64::from(bottom) <= size.height + 0.01)
        })
}

fn desktop_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "overlay" {
        return Err("Команда доступна только окну героини.".into());
    }
    if !platform::selective_overlay_input(window.app_handle()) {
        return Err(UNSUPPORTED.into());
    }
    Ok(())
}

pub(super) fn input_available() -> bool {
    #[cfg(windows)]
    { platform::input_desktop() }
    #[cfg(not(windows))]
    { true }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn presentation_current(
    state: &WindowState,
    epoch: u64,
    scene_epoch: u64,
    route_id: Option<&str>,
    frame: u64,
) -> bool {
    let style = match state.overlay.as_ref() {
        Some(style) if style["animation"]["epoch"].as_u64() == Some(scene_epoch) => style,
        _ => return false,
    };
    if state.mode.mode != Mode::Desktop || state.walk.epoch != epoch {
        return false;
    }
    match (route_id, &state.walk.active) {
        (Some(id), Some(route)) => {
            route.id == id
                && permits(style, route.kind)
                && permits_surface(state.surface.kind, route.kind)
                && route.last_frame.is_none_or(|previous| previous < frame)
        }
        (None, None) => state
            .walk
            .last_mask_frame
            .is_none_or(|previous| previous < frame),
        _ => false,
    }
}

fn restore_current_input(window: &WebviewWindow, desktop: &Desktop) {
    let (mode, mask) = {
        let state = desktop.window.lock().unwrap();
        (state.mode.mode, state.walk.cursor_mask.clone())
    };
    match mode {
        Mode::Desktop => {
            let _ = platform::set_overlay_input(window, mask.as_deref().unwrap_or_default());
        }
        Mode::Observe => {
            if !desktop.capture.is_running() && platform::enable_overlay_passthrough(window).is_ok() {
                let _ = window.show();
            }
        }
        Mode::Panel | Mode::Hidden => {
            let _ = window.hide();
        }
    }
}

#[tauri::command]
pub(super) fn get_overlay_space(app: AppHandle) -> Result<Space, String> {
    let overlay = overlay_window(&app)?;
    let (display, origin) = display(&overlay)?;
    let monitors = overlay.available_monitors().unwrap_or_default().iter().map(monitor_id).collect();
    let input = input_available() && platform::selective_overlay_input(&app);
    let desktop = app.state::<Desktop>();
    let interactive = {
        let state = desktop.window.lock().unwrap();
        input && state.mode.mode == Mode::Desktop && !state.input_locked
    };
    let cursor = if interactive { cursor(&overlay, &display) } else { None };
    let mut state = desktop.window.lock().unwrap();
    state.walk.refresh(&display);
    Ok(Space {
        epoch: state.walk.epoch,
        interactive,
        cursor,
        walk_admitted_looks: admitted_walks().collect(),
        walk_sources: walk_sources().collect(),
        monitor: display.monitor,
        monitors,
        scale: display.scale,
        work: display.work,
        work_origin: Point { x: f64::from(display.x), y: f64::from(display.y) },
        origin,
        size: display.size,
    })
}

#[tauri::command]
pub(super) fn begin_overlay_motion(
    window: WebviewWindow,
    epoch: u64,
    route_id: String,
    kind: MotionKind,
    scene_epoch: u64,
    limits: Option<Limits>,
    guard_cursor: Option<bool>,
) -> Result<(), String> {
    desktop_window(&window)?;
    if kind == MotionKind::Walk && game_session::blocks_desktop_initiative(window.app_handle()) {
        return Err(GAME_BUSY.into());
    }
    if !valid_id(&route_id) {
        return Err("Недопустимый идентификатор маршрута.".into());
    }
    let (display, origin) = display(&window)?;
    let desktop = window.state::<Desktop>();
    if desktop.capture.is_running() {
        return Err(STALE.into());
    }
    let mut window_state = desktop.window.lock().unwrap();
    window_state.walk.refresh(&display);
    if window_state.mode.mode != Mode::Desktop || window_state.input_locked || !input_available() {
        return Err(NOT_DESKTOP.into());
    }
    let style = window_state.overlay.as_ref().ok_or(STALE)?;
    if window_state.walk.epoch != epoch
        || style["animation"]["epoch"].as_u64() != Some(scene_epoch)
        || !permits(style, kind)
        || !permits_surface(window_state.surface.kind, kind)
        || window_state.walk.active.is_some() || window_state.edge.is_some()
        || window_state
            .walk
            .cursor_mask
            .as_ref()
            .is_none_or(|mask| mask.is_empty())
    {
        return Err(STALE.into());
    }
    if kind == MotionKind::Walk {
        if guard_cursor != Some(true) {
            return Err(STALE.into());
        }
        let limits = limits.ok_or("Для прогулки нужны границы маршрута.")?;
        if !limits.min_x.is_finite()
            || !limits.max_x.is_finite()
            || limits.min_x > limits.max_x
            || origin.x + 1.0 < limits.min_x
            || origin.x - 1.0 > limits.max_x
        {
            return Err("Неверные границы маршрута.".into());
        }
        let start = Point {
            x: limits.min_x,
            ..origin
        };
        let end = Point {
            x: limits.max_x,
            ..origin
        };
        let mask = visible_bounds(
            window_state.walk.cursor_mask.as_deref().unwrap_or(&[]),
            display.size,
        );
        let path = path_bounds(mask, start, end);
        if !display.work.contains(display.window_at(start))
            || !display.work.contains(display.window_at(end))
            || !clear_path(style, &display, path)
        {
            return Err("Маршрут выходит за границы рабочей области.".into());
        }
        if cursor(&window, &display).is_none_or(|cursor| {
            path.overlaps(Rect {
                x: cursor.x - 32.0,
                y: cursor.y - 32.0,
                width: 64.0,
                height: 64.0,
            })
        }) {
            return Err("Указатель находится возле маршрута.".into());
        }
    }
    window_state.walk.last_drag = None;
    window_state.walk.active = Some(Motion {
        id: route_id,
        kind,
        display,
        line_y: origin.y,
        limits,
        last_frame: None,
        last_update: Instant::now(),
        start_origin: origin,
        last_origin: origin,
    });
    Ok(())
}

#[tauri::command]
pub(super) fn present_overlay_frame(
    window: WebviewWindow,
    epoch: u64,
    route_id: Option<String>,
    scene_epoch: u64,
    frame: u64,
    origin: Option<Point>,
    mask: Option<Vec<[i32; 4]>>,
    base_offset: Option<Point>,
) -> Result<(), String> {
    desktop_window(&window)?;
    let (display, current) = display(&window)?;
    let desktop = window.state::<Desktop>();
    let motion_blocked = route_id.is_some() && (!input_available() || desktop.capture.is_running());
    let mut state = desktop.window.lock().unwrap();
    state.walk.refresh(&display);
    if state.input_locked || motion_blocked {
        state.walk.active = None;
        return Err(STALE.into());
    }
    if state.mode.mode != Mode::Desktop {
        return Err(NOT_DESKTOP.into());
    }
    let style = state.overlay.as_ref().ok_or(STALE)?;
    let profile = style["avatar"]["id"].as_str().ok_or(STALE)?.to_owned();
    if state.walk.epoch != epoch || style["animation"]["epoch"].as_u64() != Some(scene_epoch) {
        return Err(STALE.into());
    }
    if !mask
        .as_ref()
        .is_none_or(|mask| valid_mask(mask, display.size))
    {
        return Err("Недопустимые границы маски героини.".into());
    }
    if base_offset.is_some_and(|point| !offset_fits(point, display.size)) {
        return Err("Опора героини находится за краем окна.".into());
    }
    if route_id.is_none() && (origin.is_some() || state.walk.active.is_some()) {
        return Err(STALE.into());
    }
    let goal = if let Some(id) = route_id.as_deref() {
        let route = state.walk.active.as_ref().ok_or(STALE)?;
        if route.id != id
            || !permits(style, route.kind)
            || !permits_surface(state.surface.kind, route.kind)
            || route.display != display
            || route.last_frame.is_some_and(|previous| previous >= frame)
        {
            return Err(STALE.into());
        }
        if route.last_update.elapsed() > STALE_AFTER {
            state.walk.active = None;
            return Err(STALE.into());
        }
        let proposed = origin.unwrap_or(current);
        if !proposed.x.is_finite() || !proposed.y.is_finite() {
            return Err("Недопустимая позиция героини.".into());
        }
        if route.kind == MotionKind::Walk {
            let limits = route.limits.ok_or(STALE)?;
            if (proposed.y - route.line_y).abs() > 0.5
                || proposed.x < limits.min_x - 0.001
                || proposed.x > limits.max_x + 0.001
                || !display.work.contains(display.window_at(proposed))
            {
                state.walk.active = None;
                return Err("Маршрут вышел за утверждённые границы.".into());
            }
            let mask = mask
                .as_deref()
                .or(state.walk.cursor_mask.as_deref())
                .unwrap_or_default();
            let shape = visible_bounds(mask, display.size);
            let swept = path_bounds(shape, route.last_origin, proposed);
            let pointer = cursor(&window, &display).is_none_or(|cursor| {
                let margin = 32.0;
                let area = Rect {
                    x: cursor.x - margin,
                    y: cursor.y - margin,
                    width: 2.0 * margin,
                    height: 2.0 * margin,
                };
                swept.overlaps(area) && !shape.translated(route.last_origin).overlaps(area)
            });
            if !clear_path(style, &display, swept) || pointer {
                state.walk.active = None;
                return Err("На маршруте появилось препятствие.".into());
            }
            proposed
        } else {
            Point {
                x: proposed
                    .x
                    .clamp(0.0, (display.work.width - display.size.width).max(0.0)),
                y: proposed
                    .y
                    .clamp(0.0, (display.work.height - display.size.height).max(0.0)),
            }
        }
    } else {
        current
    };
    if route_id.is_none()
        && state
            .walk
            .last_mask_frame
            .is_some_and(|previous| frame <= previous)
    {
        return Err(STALE.into());
    }
    let new_mask = mask.filter(|mask| state.walk.cursor_mask.as_ref() != Some(mask));
    let new_position = origin.and_then(|_| {
        (display.position(current) != display.position(goal)).then(|| display.position(goal))
    });
    drop(state);

    // Win32 can deliver a window event synchronously inside these calls.
    // Window callbacks are allowed to re-enter the desktop state.
    if let Some(mask) = &new_mask {
        if let Err(error) = platform::set_overlay_input(&window, mask) {
            let fallback = {
                let mut state = desktop.window.lock().unwrap();
                if state.mode.mode == Mode::Desktop && state.walk.epoch == epoch {
                    state.walk.scene_changed();
                    true
                } else {
                    false
                }
            };
            if fallback {
                if set_mode(window.app_handle(), Mode::Observe).is_err() {
                    let _ = set_mode(window.app_handle(), Mode::Panel);
                }
            } else {
                restore_current_input(&window, &desktop);
            }
            return Err(error);
        }
    }
    if !presentation_current(
        &desktop.window.lock().unwrap(),
        epoch,
        scene_epoch,
        route_id.as_deref(),
        frame,
    ) {
        if new_mask.is_some() {
            restore_current_input(&window, &desktop);
        }
        return Err(STALE.into());
    }
    if let Some(position) = new_position {
        if let Err(error) = window.set_position(position) {
            let mut state = desktop.window.lock().unwrap();
            if presentation_current(&state, epoch, scene_epoch, route_id.as_deref(), frame) {
                state.walk.active = None;
            }
            drop(state);
            if new_mask.is_some() {
                restore_current_input(&window, &desktop);
            }
            return Err(error.to_string());
        }
    }
    let mut state = desktop.window.lock().unwrap();
    if !presentation_current(&state, epoch, scene_epoch, route_id.as_deref(), frame) {
        drop(state);
        if new_mask.is_some() {
            restore_current_input(&window, &desktop);
        }
        return Err(STALE.into());
    }
    let geometry_changed = new_mask.is_some() || new_position.is_some();
    if let Some(mask) = new_mask {
        state.walk.cursor_mask = Some(mask);
    }
    if let Some(base) = base_offset {
        state.walk.last_pose = Some((profile, display, base));
    }
    if route_id.is_some() {
        if let Some(route) = &mut state.walk.active {
            route.last_frame = Some(frame);
            route.last_origin = goal;
            route.last_update = Instant::now();
        }
    } else {
        state.walk.last_mask_frame = Some(frame);
    }
    drop(state);
    if geometry_changed {
        utterance::refresh(window.app_handle());
    }
    Ok(())
}

#[tauri::command]
pub(super) fn end_overlay_motion(
    window: WebviewWindow,
    epoch: u64,
    route_id: String,
    commit: Option<bool>,
) -> Result<(), String> {
    desktop_window(&window)?;
    let desktop = window.state::<Desktop>();
    let capturing = desktop.capture.is_running();
    let mut state = desktop.window.lock().unwrap();
    if epoch != state.walk.epoch
        || !state
            .walk
            .active
            .as_ref()
            .is_some_and(|route| route.id == route_id)
    {
        return Err(STALE.into());
    }
    let motion = state.walk.active.take().unwrap();
    if commit == Some(true) && motion.kind == MotionKind::Drag && motion.last_frame.is_some()
        && !state.input_locked && !capturing && permits_surface(state.surface.kind, motion.kind)
        && state.overlay.as_ref().is_some_and(|style| permits(style, motion.kind)) && input_available() {
        let character = state
            .overlay
            .as_ref()
            .and_then(|style| style["avatar"]["id"].as_str())
            .unwrap_or_default()
            .to_owned();
        state.walk.last_drag = Some((
            character,
            motion.display,
            motion.last_origin,
            Instant::now(),
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Preference {
    Pin,
}

pub(super) fn suspend_initiative(app: &AppHandle, passive_actions: bool) {
    let desktop = app.state::<Desktop>();
    let mut state = desktop.window.lock().unwrap();
    if state.walk.active.as_ref().is_some_and(|motion| motion.kind == MotionKind::Walk) {
        state.walk.active = None;
    }
    drop(state);
    let action = if passive_actions { "pause_actions" } else { "suspend" };
    let _ = app.emit_to("overlay", WALK_EVENT, serde_json::json!({ "action": action }));
}

#[tauri::command]
pub(super) fn walk_overlay_action(window: WebviewWindow, action: Preference) -> Result<(), String> {
    if window.label() != "main" {
        return Err(UNSUPPORTED.into());
    }
    match action {
        Preference::Pin => toggle_pin(window.app_handle()),
    }
}

#[tauri::command]
pub(super) fn walk_overlay_actions(
    window: WebviewWindow,
    visible: bool,
    immediate: Option<bool>,
) -> Result<bool, String> {
    desktop_window(&window)?;
    if !cfg!(windows) { return Ok(false); }
    let app = window.app_handle();
    let kind = if visible {
        let desktop = app.state::<Desktop>();
        let suppressed = desktop.window.lock().unwrap().overlay.as_ref()
            .is_some_and(|view| view["actions_suppressed"] == true);
        if suppressed || game_session::blocks_desktop_initiative(app)
            || !super::surface::can_show_actions(app) {
            return Ok(false);
        }
        "actions"
    } else if immediate == Some(true) {
        "hide_actions"
    } else {
        "dismiss_actions"
    };
    app.emit_to("main", "companion://surface", serde_json::json!({ "kind": kind }))
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub(super) fn walk_overlay_menu(window: WebviewWindow) -> Result<(), String> {
    desktop_window(&window)?;
    let app = window.app_handle();
    let desktop = app.state::<Desktop>();
    if !input_available() || desktop.capture.is_running() {
        return Err(NOT_DESKTOP.into());
    }
    let (question, ready) = {
        let state = desktop.window.lock().unwrap();
        if state.mode.mode != Mode::Desktop || !state.mode.interactive || state.input_locked || state.walk.dragging() {
            return Err(NOT_DESKTOP.into());
        }
        let view = state.overlay.as_ref().ok_or(STALE)?;
        (super::surface::question_action(view), view["reply_ready"] == true)
    };
    if super::surface::can_show_actions(app) {
        return app.emit_to("main", "companion://surface", serde_json::json!({ "kind": "actions" }))
            .map_err(|error| error.to_string());
    }
    // Retain a keyboard-accessible native fallback when passive placement isn't safe.
    let menu = tauri::menu::Menu::new(app).map_err(|error| error.to_string())?;
    let actions = [Some(question), ready.then_some(("read", "Читать")), Some(("settings", "Настройки"))];
    for (id, title) in actions.into_iter().flatten() {
        let item = tauri::menu::MenuItem::with_id(app, id, title, true, None::<&str>)
            .map_err(|error| error.to_string())?;
        menu.append(&item).map_err(|error| error.to_string())?;
    }
    window.popup_menu(&menu).map_err(|error| error.to_string())
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Home {
    monitor: String,
    x: f64,
    y: f64,
}

fn offset_fits(point: Point, size: Size) -> bool {
    (0.0..=size.width).contains(&point.x) && (0.0..=size.height).contains(&point.y)
}

fn emit_profile(app: &AppHandle, character: &str, changes: Value) -> Result<(), String> {
    app.emit_to("main", "companion://walk-profile", serde_json::json!({
        "characterId": character, "changes": changes,
    })).map_err(|error| error.to_string())
}

fn toggle_pin(app: &AppHandle) -> Result<(), String> {
    if !platform::selective_overlay_input(app) {
        return Err(UNSUPPORTED.into());
    }
    let overlay = overlay_window(app)?;
    let (screen, origin) = display(&overlay)?;
    let desktop = app.state::<Desktop>();
    let (character, changes) = {
        let mut state = desktop.window.lock().unwrap();
        state.walk.active = None;
        let snapshot = state.overlay.as_ref().ok_or(STALE)?;
        let character = snapshot["avatar"]["id"].as_str().ok_or(STALE)?.to_owned();
        let changes = if snapshot["walk"]["walk_pinned"] == true {
            serde_json::json!({ "walk_pinned": false, "pinned_anchor": null })
        } else {
            let (_, _, offset) = state.walk.last_pose.as_ref()
                .filter(|(profile, measured, _)| *profile == character && *measured == screen)
                .ok_or("Сначала покажи героиню на рабочем столе.")?;
            let anchor = Home { monitor: screen.monitor, x: origin.x + offset.x, y: origin.y + offset.y };
            serde_json::json!({ "walk_pinned": true, "pinned_anchor": anchor })
        };
        (character, changes)
    };
    app.emit_to("overlay", WALK_EVENT, serde_json::json!({ "action": "stop" }))
        .map_err(|error| error.to_string())?;
    emit_profile(app, &character, changes)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ProfileChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    walk_home: Option<Home>,
}

#[tauri::command]
pub(super) fn walk_overlay_profile(
    window: WebviewWindow,
    character_id: String,
    changes: ProfileChanges,
) -> Result<(), String> {
    desktop_window(&window)?;
    let desktop = window.state::<Desktop>();
    let mut state = desktop.window.lock().unwrap();
    if state.mode.mode != Mode::Desktop
        || !state
            .overlay
            .as_ref()
            .is_some_and(|style| style["avatar"]["id"] == character_id.as_str())
    {
        return Err(STALE.into());
    }
    let pinned = state.overlay.as_ref().is_some_and(|style| style["walk"]["walk_pinned"] == true);
    if let Some(home) = &changes.walk_home {
        let Some((profile, display, origin, released)) = state.walk.last_drag.take() else {
            return Err(STALE.into());
        };
        let home_point = Rect {
            x: home.x,
            y: home.y,
            width: 0.0,
            height: 0.0,
        };
        if profile != character_id
            || home.monitor != display.monitor
            || !home.x.is_finite()
            || !home.y.is_finite()
            || released.elapsed() > Duration::from_secs(3)
            || !display.work.contains(home_point)
            || !display.window_at(origin).contains(home_point)
        {
            return Err(STALE.into());
        }
    }
    let mut patch = serde_json::to_value(&changes).map_err(|error| error.to_string())?;
    if pinned && changes.walk_home.is_some() {
        let home = patch.as_object_mut().and_then(|object| object.remove("walk_home"));
        if let Some(home) = home { patch["pinned_anchor"] = home; }
    }
    drop(state);
    emit_profile(window.app_handle(), &character_id, patch)
}

#[tauri::command]
pub(super) fn restore_overlay_home(
    window: WebviewWindow,
    epoch: u64,
    scene_epoch: u64,
    origin: Point,
    base_offset: Point,
) -> Result<(), String> {
    if window.label() != "overlay" || !platform::overlay_support(window.app_handle()).can_observe() {
        return Err(UNSUPPORTED.into());
    }
    let (display, position) = display(&window)?;
    let monitors = window.available_monitors().unwrap_or_default();
    let desktop = window.state::<Desktop>();
    let mut state = desktop.window.lock().unwrap();
    state.walk.refresh(&display);
    let snapshot = state.overlay.as_ref().ok_or(STALE)?;
    let mode = state.mode.mode;
    let walk = &snapshot["walk"];
    let pinned = walk["walk_pinned"] == true;
    if !matches!(mode, Mode::Desktop | Mode::Observe)
        || state.input_locked || !input_available()
        || state.walk.epoch != epoch
        || (!pinned && (state.walk.restored || mode != Mode::Desktop))
        || state.walk.active.is_some() || state.edge.is_some()
        || snapshot["animation"]["epoch"].as_u64() != Some(scene_epoch)
    {
        return Err(STALE.into());
    }
    let anchor = if pinned && walk["pinned_anchor"].is_object() {
        &walk["pinned_anchor"]
    } else {
        &walk["walk_home"]
    };
    let home = serde_json::from_value::<Home>(anchor.clone())
        .map_err(|_| "Домашняя точка не сохранена.")?;
    if (home.monitor != display.monitor && (!pinned || monitors.iter().any(|monitor| monitor_id(monitor) == home.monitor)))
        || !origin.x.is_finite()
        || !origin.y.is_finite()
        || !offset_fits(base_offset, display.size)
        || (origin.x + base_offset.x - home.x).abs() > 0.75
        || (origin.y + base_offset.y - home.y).abs() > 0.75
    {
        return Err(STALE.into());
    }
    let origin = Point {
        x: origin
            .x
            .clamp(0.0, (display.work.width - display.size.width).max(0.0)),
        y: origin
            .y
            .clamp(0.0, (display.work.height - display.size.height).max(0.0)),
    };
    drop(state);
    if display.position(position) != display.position(origin) {
        window.set_position(display.position(origin)).map_err(|error| error.to_string())?;
    }
    let mut state = desktop.window.lock().unwrap();
    if state.mode.mode != mode || state.walk.epoch != epoch || state.walk.active.is_some() || state.edge.is_some()
        || state.overlay.as_ref().is_none_or(|snapshot| snapshot["animation"]["epoch"].as_u64() != Some(scene_epoch))
    {
        return Err(STALE.into());
    }
    if !pinned { state.walk.restored = true; }
    drop(state);
    if display.position(position) != display.position(origin) {
        utterance::refresh(window.app_handle());
    }
    Ok(())
}

pub(super) fn refresh_display(app: &AppHandle) -> bool {
    let Ok(window) = overlay_window(app) else { return false };
    let Ok((display, _)) = display(&window) else { return false };
    let desktop = app.state::<Desktop>();
    let mut window = desktop.window.lock().unwrap();
    window.walk.refresh(&display);
    window.walk.take_display_change()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn monitor() -> Display {
        Display {
            monitor: "left".into(),
            x: -1740,
            y: 120,
            scale: 1.5,
            work: Rect {
                x: 0.0,
                y: 0.0,
                width: 1160.0,
                height: 640.0,
            },
            size: Size {
                width: 300.0,
                height: 360.0,
            },
        }
    }

    fn storm() -> Value {
        json!({
            "avatar": {"id":"yoruichi","look":"storm","framing":"full","motion":true},
            "animation":{"epoch":3},
            "scale":1.0,
            "walk":{"initiative":"event","walk_auto":true,"busy":false,"reduced":false,"walk_pinned":false,"overlay_drag":true,"walk_obstacles":[]}
        })
    }

    #[test]
    fn walk_permissions_come_from_the_build_instead_of_the_webview_command() {
        let mut scene = storm();
        assert_eq!(permits(&scene, MotionKind::Walk), admitted_walks().any(|look| look == "storm"));
        scene["walk"]["walk_admitted_looks"] = json!(["unapproved-look"]);
        scene["avatar"]["look"] = json!("unapproved-look");
        assert!(!permits(&scene, MotionKind::Walk));
        scene["avatar"]["look"] = json!("storm");
        scene["avatar"]["framing"] = json!("head");
        assert!(!permits(&scene, MotionKind::Walk));
        assert!(permits(&scene, MotionKind::Drag));
    }

    #[test]
    fn local_position_rounds_at_the_final_physical_boundary() {
        let display = monitor();
        let position = display.position(Point { x: 102.2, y: 20.0 });
        assert_eq!(position, PhysicalPosition::new(-1587, 150));
        assert_eq!(
            display.logical(position.x.into(), position.y.into()),
            Point { x: 102.0, y: 20.0 }
        );
        assert!(
            display
                .work
                .contains(display.window_at(Point { x: 860.0, y: 280.0 }))
        );
        assert!(
            !display
                .work
                .contains(display.window_at(Point { x: 861.0, y: 280.0 }))
        );
    }

    #[test]
    fn obstacles_block_swept_silhouette_and_leave_other_monitors_alone() {
        let mut scene = storm();
        let display = monitor();
        let shape = visible_bounds(&[[10, 0, 40, 100]], display.size);
        let swept = path_bounds(shape, Point { x: 1.0, y: 24.0 }, Point { x: 77.0, y: 24.0 });
        scene["walk"]["walk_obstacles"] =
            json!([{"monitor":"right","x":60,"y":38,"width":20,"height":11}]);
        assert!(clear_path(&scene, &display, swept));
        scene["walk"]["walk_obstacles"][0]["monitor"] = json!("left");
        assert!(!clear_path(&scene, &display, swept));
    }

    #[test]
    fn motion_policy_distinguishes_walking_from_explicit_drag() {
        let mut scene = storm();
        assert!(permits(&scene, MotionKind::Walk));
        scene["walk"]["busy"] = json!(true);
        assert!(!permits(&scene, MotionKind::Walk));
        assert!(permits(&scene, MotionKind::Drag));
        scene["walk"]["speech_busy"] = json!(true);
        assert!(!permits(&scene, MotionKind::Drag));
        scene["walk"]["speech_busy"] = json!(false);
        scene["walk"]["busy"] = json!(false);
        scene["walk"]["walk_pinned"] = json!(true);
        assert!(!permits(&scene, MotionKind::Walk));
        assert!(permits(&scene, MotionKind::Drag));
        scene["walk"]["overlay_drag"] = json!(false);
        assert!(!permits(&scene, MotionKind::Drag));
        scene["walk"]["walk_pinned"] = json!(false);
        scene["avatar"]["framing"] = json!("torso");
        assert!(!permits(&scene, MotionKind::Walk));
    }

    #[test]
    fn passive_surface_allows_drag_while_active_surfaces_block_motion() {
        assert!(permits_surface(SurfaceKind::Closed, MotionKind::Walk));
        assert!(permits_surface(SurfaceKind::Closed, MotionKind::Drag));
        assert!(!permits_surface(SurfaceKind::Actions, MotionKind::Walk));
        assert!(permits_surface(SurfaceKind::Actions, MotionKind::Drag));
        for surface in [SurfaceKind::Compose, SurfaceKind::Confirm, SurfaceKind::Crop, SurfaceKind::Read] {
            assert!(!permits_surface(surface, MotionKind::Walk));
            assert!(!permits_surface(surface, MotionKind::Drag));
        }
    }

    #[test]
    fn obsolete_motion_commands_cannot_be_deserialized_as_preferences() {
        for action in ["walk", "inspect", "home", "corner", "stop", "anchor", "suspend", "auto", "panel"] {
            assert!(serde_json::from_value::<Preference>(json!(action)).is_err());
        }
        assert!(serde_json::from_value::<Preference>(json!("pin")).is_ok());
        assert!(serde_json::from_value::<ProfileChanges>(json!({"walk_auto":true})).is_err());
        let mut scene = storm();
        scene["walk"]["initiative"] = json!("off");
        assert!(!permits(&scene, MotionKind::Walk));
        assert!(permits(&scene, MotionKind::Drag));
        scene["walk"]["initiative"] = json!("event");
        scene["walk"]["walk_auto"] = json!(false);
        assert!(!permits(&scene, MotionKind::Walk));
    }

    #[test]
    fn native_mask_rejects_outside_and_overflowing_rectangles() {
        let size = monitor().size;
        assert!(valid_mask(&[[0, 0, 300, 360]], size));
        assert!(!valid_mask(&[[0, 0, 301, 360]], size));
        assert!(!valid_mask(&[[i32::MAX, 0, i32::MAX, 360]], size));
    }
}
