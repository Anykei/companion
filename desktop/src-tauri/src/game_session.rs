use super::{Desktop, game_detector::Classification};
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Emitter, Manager, WebviewWindow,
    menu::{Menu, MenuItem},
};
use uuid::Uuid;

#[path = "auto_session.rs"]
pub(crate) mod auto;

#[cfg(windows)]
use {
    super::{
        game_detector::{Detector, classify_bgra},
        walk,
    },
    crate::platform::{self, CaptureKind, GameCapture, GameGeometry, GameWindow},
    base64::{Engine as _, engine::general_purpose::STANDARD},
    image::{DynamicImage, RgbaImage, codecs::jpeg::JpegEncoder},
    tokio_util::sync::CancellationToken,
};

const EVENT: &str = "companion://game-session";
const NOT_SUPPORTED: &str = "Наблюдение за одним окном недоступно в этой системе.";
const CANDIDATE_LIFETIME: Duration = Duration::from_secs(5);
#[cfg(windows)]
const FRAME_INTERVAL: Duration = Duration::from_millis(500);
#[cfg(windows)]
const TICKET_LIFETIME: Duration = Duration::from_secs(90);
#[cfg(windows)]
const PREVIEW_LIFETIME: Duration = Duration::from_secs(180);
#[cfg(windows)]
const OUTDATED: &str = "Окно или зона изменились. Подтверди настройки снова.";

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    #[default]
    Idle,
    Configuring,
    Watching,
    Paused,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Profile {
    #[default]
    Synthetic,
    WarThunder,
}

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Zone {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Zone {
    fn rect(self, width: u32, height: u32) -> Option<[u32; 4]> {
        if [self.x, self.y, self.width, self.height]
            .iter()
            .any(|value| !value.is_finite() || !(0.0..=1.0).contains(value))
            || self.x + self.width > 1.0 + f64::EPSILON
            || self.y + self.height > 1.0 + f64::EPSILON
        {
            return None;
        }
        let left = (self.x * f64::from(width)).floor() as u32;
        let top = (self.y * f64::from(height)).floor() as u32;
        let right = ((self.x + self.width) * f64::from(width))
            .ceil()
            .min(f64::from(width)) as u32;
        let bottom = ((self.y + self.height) * f64::from(height))
            .ceil()
            .min(f64::from(height)) as u32;
        let w = right.checked_sub(left)?;
        let h = bottom.checked_sub(top)?;
        (w >= 16 && h >= 12 && u64::from(w) * u64::from(h) <= 1_500_000)
            .then_some([left, top, w, h])
    }
}

#[derive(Clone, Serialize)]
pub(super) struct Diagnostic {
    classification: Classification,
    contrast: Option<u8>,
    contrast_suitable: Option<bool>,
    elapsed_ms: u64,
    dropped: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    candidate: Option<&'static str>,
    candidates: u64,
}

#[derive(Clone)]
struct Pending {
    id: Uuid,
    match_id: Option<Uuid>,
    outcome: &'static str,
    confirmed: Instant,
}

impl Pending {
    fn remaining(&self) -> Option<u64> {
        let remaining = CANDIDATE_LIFETIME.checked_sub(self.confirmed.elapsed())?;
        (remaining.as_millis() > 0).then_some(millis(remaining))
    }
}

#[derive(Clone, Serialize)]
struct CandidateView {
    id: Uuid,
    match_id: Uuid,
    outcome: &'static str,
    remaining_ms: u64,
}

#[derive(Clone, Serialize)]
pub(super) struct Source {
    id: Uuid,
    label: String,
}

#[derive(Serialize)]
pub(super) struct Preview {
    width: u32,
    height: u32,
    preview_data_url: String,
    source_name: String,
}

#[derive(Clone, Serialize)]
pub(crate) struct Status {
    supported: bool,
    phase: Phase,
    revision: u64,
    reason: Option<&'static str>,
    source_name: Option<String>,
    profile: Profile,
    count_results: bool,
    user_paused: bool,
    desktop_blocked: bool,
    diagnostic: Option<Diagnostic>,
    candidate: Option<CandidateView>,
    candidates: u64,
    auto_enabled: bool,
    game_id: Option<&'static str>,
    auto_scene: Option<super::game_detector::GameScene>,
    auto_bounds: Option<super::game_detector::FrameBounds>,
    auto_candidate: Option<auto::CandidateView>,
}

#[derive(Default)]
struct Data {
    phase: Phase,
    revision: u64,
    reason: Option<&'static str>,
    source_name: Option<String>,
    profile: Profile,
    count_results: bool,
    match_id: Option<Uuid>,
    settled: bool,
    issued_match: Option<Uuid>,
    user_paused: bool,
    diagnostic: Option<Diagnostic>,
    pending: Option<Pending>,
    candidates: u64,
    auto_enabled: bool,
    auto_game: Option<&'static str>,
    desktop_latch: bool,
    auto_scene: Option<super::game_detector::GameScene>,
    auto_bounds: Option<super::game_detector::FrameBounds>,
    auto_pending: Option<auto::Pending>,
    #[cfg(windows)]
    auto_binding: Option<auto::Binding>,
    #[cfg(windows)]
    auto_round: Option<Uuid>,
    #[cfg(windows)]
    auto_job: Option<auto::Job>,
    #[cfg(windows)]
    auto_preview: Option<auto::PreviewRequest>,
    #[cfg(windows)]
    tickets: Option<Tickets>,
    #[cfg(windows)]
    selection: Option<Selection>,
    #[cfg(windows)]
    preview_job: Option<(u64, CancellationToken)>,
    #[cfg(windows)]
    worker: Option<Worker>,
}

impl Data {
    fn game_active(&self) -> bool {
        matches!(self.phase, Phase::Watching | Phase::Paused)
            && (!self.auto_enabled || self.auto_game.is_some())
    }

    fn blocks_desktop_initiative(&self) -> bool {
        self.game_active() || self.auto_enabled && self.desktop_latch
    }

    fn assign_auto_game(&mut self, game_id: Option<&'static str>) {
        self.auto_game = game_id;
        self.desktop_latch |= game_id.is_some();
    }

    fn invalidate(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.pending = None;
        self.diagnostic = None;
        self.auto_pending = None;
        self.auto_scene = None;
        self.auto_bounds = None;
        #[cfg(windows)]
        { self.auto_round = None; }
    }

    fn stop(&mut self, reason: Option<&'static str>) {
        self.invalidate();
        self.phase = Phase::Idle;
        self.reason = reason;
        self.source_name = None;
        self.count_results = false;
        self.match_id = None;
        self.settled = false;
        self.issued_match = None;
        self.user_paused = false;
        self.auto_enabled = false;
        self.auto_game = None;
        self.desktop_latch = false;
        #[cfg(windows)]
        {
            self.tickets = None;
            self.selection = None;
            self.auto_binding = None;
            self.auto_preview = None;
            if let Some(job) = &self.auto_job {
                job.cancel.cancel();
            }
            if let Some((_, cancel)) = &self.preview_job {
                cancel.cancel();
            }
            if let Some(worker) = &self.worker {
                worker.cancel.cancel();
            }
        }
    }

    fn status(&self, supported: bool) -> Status {
        let alive = self
            .pending
            .as_ref()
            .and_then(|pending| Some((pending, pending.remaining()?)));
        let diagnostic = self.diagnostic.as_ref().map(|diagnostic| Diagnostic {
            candidate: if self.auto_enabled { diagnostic.candidate } else { alive.map(|(pending, _)| pending.outcome) },
            ..diagnostic.clone()
        });
        Status {
            supported,
            phase: self.phase,
            revision: self.revision,
            reason: self.reason,
            source_name: self.source_name.clone(),
            profile: self.profile,
            count_results: self.count_results,
            user_paused: self.user_paused,
            desktop_blocked: self.blocks_desktop_initiative(),
            diagnostic,
            candidates: self.candidates,
            auto_enabled: self.auto_enabled,
            game_id: self.auto_game,
            auto_scene: self.auto_scene,
            auto_bounds: self.auto_bounds,
            auto_candidate: self.auto_pending.as_ref().and_then(auto::Pending::view),
            candidate: alive
                .filter(|_| !self.settled)
                .and_then(|(pending, remaining_ms)| {
                    Some(CandidateView {
                        id: pending.id,
                        match_id: pending.match_id?,
                        outcome: pending.outcome,
                        remaining_ms,
                    })
                }),
        }
    }
}

#[derive(Default)]
pub(super) struct GameState {
    data: Mutex<Data>,
    support: tokio::sync::OnceCell<bool>,
    tray: Mutex<Option<Tray>>,
    tray_available: AtomicBool,
    tray_update: AtomicBool,
    idle: tokio::sync::Notify,
}

#[cfg(windows)]
struct Tickets {
    expires: Instant,
    sources: Vec<(Source, platform::Candidate)>,
}

#[cfg(windows)]
struct Selection {
    window: GameWindow,
    geometry: GameGeometry,
    pixels: RgbaImage,
    expires: Instant,
    checked: Option<(Zone, Profile)>,
}

#[cfg(windows)]
struct Worker {
    id: Uuid,
    cancel: CancellationToken,
    window: GameWindow,
}

struct Tray {
    status: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis().min(u128::from(u64::MAX)) as u64
}

fn panel(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err(NOT_SUPPORTED.into());
    }
    Ok(())
}

#[cfg(windows)]
fn configuration_window(window: &WebviewWindow) -> Result<(), String> {
    panel(window)?;
    let desktop = window.state::<Desktop>();
    if desktop.window.lock().unwrap().surface.kind != super::surface::Kind::Settings
        || !window.is_visible().unwrap_or(false)
        || window.is_minimized().unwrap_or(true)
        || desktop.capture.is_running()
    {
        return Err("Открой настройки и заверши разовый захват перед выбором окна.".into());
    }
    Ok(())
}

fn publish(app: &AppHandle, tray_changed: bool) {
    let desktop = app.state::<Desktop>();
    let game = &desktop.game;
    let status = game
        .data
        .lock()
        .unwrap()
        .status(*game.support.get().unwrap_or(&cfg!(windows)));
    let _ = app.emit_to("main", EVENT, status);
    if cfg!(windows) && tray_changed && !game.tray_update.swap(true, Ordering::AcqRel) {
        let handle = app.clone();
        if app
            .run_on_main_thread(move || update_tray(&handle))
            .is_err()
        {
            game.tray_available.store(false, Ordering::Release);
            game.tray_update.store(false, Ordering::Release);
        }
    }
}

pub(super) fn configure_tray(app: &AppHandle, menu: &Menu<tauri::Wry>) -> tauri::Result<()> {
    if !cfg!(windows) {
        return Ok(());
    }
    let status = MenuItem::with_id(
        app,
        "game-status",
        "Игровая сессия выключена",
        false,
        None::<&str>,
    )?;
    let pause = MenuItem::with_id(
        app,
        "game-pause",
        "Приостановить наблюдение",
        false,
        None::<&str>,
    )?;
    let stop = MenuItem::with_id(
        app,
        "game-stop",
        "Остановить наблюдение",
        false,
        None::<&str>,
    )?;
    menu.append(&status)?;
    menu.append(&pause)?;
    menu.append(&stop)?;
    *app.state::<Desktop>().game.tray.lock().unwrap() = Some(Tray {
        status,
        pause,
        stop,
    });
    Ok(())
}

pub(super) fn tray_installed(app: &AppHandle, installed: bool) {
    app.state::<Desktop>()
        .game
        .tray_available
        .store(installed, Ordering::Release);
}

fn update_tray(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let game = &desktop.game;
    game.tray_update.store(false, Ordering::Release);
    let (active, paused, title) = {
        let data = game.data.lock().unwrap();
        let title = match (data.phase, data.reason) {
            (Phase::Watching, _) => "Игровая сессия: наблюдение",
            (Phase::Paused, Some("waiting_game")) => "Игровая сессия: поиск разрешённой игры",
            (Phase::Paused, Some("profile_unverified")) => "War Thunder: экспериментальный профиль",
            (Phase::Paused, Some("user_paused")) => "Игровая сессия: пауза",
            (Phase::Paused, Some("window_minimized")) => "Игровая сессия: окно свёрнуто",
            (Phase::Paused, Some("manual_capture")) => "Игровая сессия: разовый захват",
            (Phase::Paused, Some("zone_changed")) => "Игровая сессия: проверь зону",
            (Phase::Paused, _) => "Игровая сессия: ожидание окна",
            (_, Some("window_closed")) => "Игровая сессия: окно закрыто",
            (_, Some("locked")) => "Игровая сессия остановлена при блокировке",
            (_, Some("device" | "source_denied")) => "Игровая сессия: источник недоступен",
            _ => "Игровая сессия выключена",
        };
        let title = match (data.auto_enabled, data.source_name.as_deref(), data.phase, data.auto_scene) {
            (true, Some(name), Phase::Watching, scene) => {
                use super::game_detector::GameScene;
                let scene = match scene {
                    Some(GameScene::Menu) => "Меню",
                    Some(GameScene::Start) => "Начало боя",
                    Some(GameScene::Live) => "Идёт бой",
                    Some(GameScene::Result) => "Итог",
                    Some(GameScene::Replay) => "Повтор",
                    _ => "Распознавание",
                };
                format!("{name} · {scene} · Локально")
            }
            _ => title.to_owned(),
        };
        (data.game_active() || data.auto_enabled, data.user_paused, title)
    };
    let Some(icon) = app.tray_by_id("companion") else {
        game.tray_available.store(false, Ordering::Release);
        return;
    };
    let tray = game.tray.lock().unwrap();
    let installed = tray.as_ref().is_some_and(|tray| {
        tray.status.set_text(&title).is_ok()
            && tray.pause.set_enabled(active).is_ok()
            && tray
                .pause
                .set_text(if paused {
                    "Продолжить наблюдение"
                } else {
                    "Приостановить наблюдение"
                })
                .is_ok()
            && tray.stop.set_enabled(active).is_ok()
            && icon.set_tooltip(Some(&title)).is_ok()
    });
    game.tray_available.store(installed, Ordering::Release);
}

pub(super) fn menu_action(app: &AppHandle, id: &str) -> bool {
    match id {
        "game-pause" => pause(app, None),
        "game-stop" => {
            let was_auto = app.state::<Desktop>().game.data.lock().unwrap().auto_enabled;
            stop(app, None);
            if was_auto {
                let _ = app.emit_to(
                    "main", "companion://desktop-action",
                    serde_json::json!({ "action": "game_auto_stopped" }),
                );
            }
        }
        _ => return false,
    }
    true
}

pub(crate) fn blocks_desktop_initiative(app: &AppHandle) -> bool {
    app.state::<Desktop>()
        .game
        .data
        .lock()
        .unwrap()
        .blocks_desktop_initiative()
}

pub(super) fn stop(app: &AppHandle, reason: Option<&'static str>) {
    app.state::<Desktop>()
        .game
        .data
        .lock()
        .unwrap()
        .stop(reason);
    publish(app, true);
}

pub(super) fn discard_configuration(app: &AppHandle) {
    let desktop = app.state::<Desktop>();
    let mut data = desktop.game.data.lock().unwrap();
    if data.phase == Phase::Configuring {
        data.stop(None);
        drop(data);
        publish(app, true);
    }
}

pub(super) async fn wait_until_idle(app: &AppHandle) {
    #[cfg(windows)]
    {
        let desktop = app.state::<Desktop>();
        let game = &desktop.game;
        loop {
            let idle = game.idle.notified();
            let idle_now = {
                let data = game.data.lock().unwrap();
                data.worker.is_none() && data.preview_job.is_none() && data.auto_job.is_none()
            };
            if idle_now {
                break;
            }
            idle.await;
        }
    }
    #[cfg(not(windows))]
    let _ = app;
}

fn pause(app: &AppHandle, paused: Option<bool>) {
    let desktop = app.state::<Desktop>();
    let mut data = desktop.game.data.lock().unwrap();
    let requested = paused.unwrap_or(!data.user_paused);
    if (!data.game_active() && !data.auto_enabled) || data.user_paused == requested {
        return;
    }
    data.invalidate();
    data.user_paused = requested;
    if requested {
        data.phase = Phase::Paused;
        data.reason = Some("user_paused");
    }
    drop(data);
    publish(app, true);
}

#[tauri::command]
pub(super) async fn game_session_status(window: WebviewWindow) -> Result<Status, String> {
    panel(&window)?;
    let desktop = window.state::<Desktop>();
    let game = &desktop.game;
    let supported = game
        .support
        .get_or_init(|| async {
            if cfg!(windows) {
                crate::platform::capture_info().await.window
            } else {
                false
            }
        })
        .await;
    let status = game.data.lock().unwrap().status(*supported);
    Ok(status)
}

#[tauri::command]
pub(super) async fn game_session_sources(window: WebviewWindow) -> Result<Vec<Source>, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    return Err(NOT_SUPPORTED.into());
    #[cfg(windows)]
    {
        configuration_window(&window)?;
        let desktop = window.state::<Desktop>();
        let game = &desktop.game;
        if !*game
            .support
            .get_or_init(|| async { platform::capture_info().await.window })
            .await
        {
            return Err(NOT_SUPPORTED.into());
        }
        let revision = {
            let mut data = game.data.lock().unwrap();
            if data.game_active() || data.auto_job.is_some() || data.worker.is_some() || data.preview_job.is_some() {
                return Err("Сначала останови текущую игровую сессию.".into());
            }
            data.stop(None);
            data.phase = Phase::Configuring;
            data.revision
        };
        publish(window.app_handle(), true);
        let candidates =
            tokio::task::spawn_blocking(|| platform::list_sources(CaptureKind::Window))
                .await
                .map_err(|_| platform::NO_FRAME)??;
        configuration_window(&window)?;
        let mut data = game.data.lock().unwrap();
        if data.revision != revision {
            return Err(OUTDATED.into());
        }
        let sources: Vec<_> = candidates
            .into_iter()
            .map(|candidate| {
                (
                    Source {
                        id: Uuid::new_v4(),
                        label: candidate.label(),
                    },
                    candidate,
                )
            })
            .collect();
        let choices = sources.iter().map(|(choice, _)| choice.clone()).collect();
        data.tickets = Some(Tickets {
            expires: Instant::now() + TICKET_LIFETIME,
            sources,
        });
        Ok(choices)
    }
}

#[tauri::command]
pub(super) async fn game_session_select(
    window: WebviewWindow,
    source_id: Uuid,
) -> Result<Preview, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = source_id;
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        configuration_window(&window)?;
        let desktop = window.state::<Desktop>();
        let token = desktop.shutdown.child_token();
        let game = &desktop.game;
        let (source, revision) = {
            let mut data = game.data.lock().unwrap();
            if data.phase != Phase::Configuring
                || data.worker.is_some()
                || data.preview_job.is_some()
            {
                return Err(OUTDATED.into());
            }
            let source = data
                .tickets
                .take()
                .filter(|tickets| tickets.expires > Instant::now())
                .and_then(|tickets| {
                    tickets
                        .sources
                        .into_iter()
                        .find(|(source, _)| source.id == source_id)
                })
                .ok_or(OUTDATED)?;
            data.invalidate();
            data.preview_job = Some((data.revision, token.clone()));
            (source, data.revision)
        };
        let (choice, candidate) = source;
        let result = tokio::task::spawn_blocking(move || {
            let (window, geometry, pixels) = platform::game_preview(candidate, &token)?;
            let scale = (1100.0 / f64::from(geometry.width))
                .min(750.0 / f64::from(geometry.height))
                .min(1.0);
            let preview = image::imageops::thumbnail(
                &pixels,
                (f64::from(geometry.width) * scale).round().max(1.0) as u32,
                (f64::from(geometry.height) * scale).round().max(1.0) as u32,
            );
            let preview = DynamicImage::ImageRgba8(preview).into_rgb8();
            let mut jpeg = Vec::new();
            JpegEncoder::new_with_quality(&mut jpeg, 78)
                .encode_image(&preview)
                .map_err(|_| platform::NO_FRAME)?;
            Ok::<_, String>((
                window,
                geometry,
                pixels,
                format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)),
            ))
        })
        .await
        .map_err(|_| platform::NO_FRAME.to_owned())
        .and_then(|result| result);
        let allowed = configuration_window(&window).is_ok();
        let mut data = game.data.lock().unwrap();
        if data
            .preview_job
            .as_ref()
            .is_none_or(|(owner, _)| *owner != revision)
        {
            return Err(OUTDATED.into());
        }
        data.preview_job = None;
        game.idle.notify_one();
        if data.revision != revision {
            return Err(OUTDATED.into());
        }
        if !allowed {
            data.stop(None);
            return Err(OUTDATED.into());
        }
        let (selected, geometry, pixels, preview_data_url) = result?;
        let source_name = choice.label;
        data.selection = Some(Selection {
            window: selected,
            geometry,
            pixels,
            expires: Instant::now() + PREVIEW_LIFETIME,
            checked: None,
        });
        data.source_name = Some(source_name.clone());
        drop(data);
        publish(window.app_handle(), true);
        let app = window.app_handle().clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(PREVIEW_LIFETIME).await;
            let desktop = app.state::<Desktop>();
            let mut data = desktop.game.data.lock().unwrap();
            if data.revision == revision && data.phase == Phase::Configuring {
                data.stop(Some("source_denied"));
                drop(data);
                publish(&app, true);
            }
        });
        Ok(Preview {
            width: geometry.width,
            height: geometry.height,
            preview_data_url,
            source_name,
        })
    }
}

#[tauri::command]
pub(super) fn game_session_probe(
    window: WebviewWindow,
    zone: Zone,
    profile: Profile,
) -> Result<Diagnostic, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = (zone, profile);
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        configuration_window(&window)?;
        let desktop = window.state::<Desktop>();
        let mut data = desktop.game.data.lock().unwrap();
        let selected = data
            .selection
            .as_mut()
            .filter(|selection| selection.expires > Instant::now())
            .ok_or(OUTDATED)?;
        let [left, top, width, height] = zone
            .rect(selected.geometry.width, selected.geometry.height)
            .ok_or("Выбери прямоугольник заголовка внутри окна.")?;
        let start = Instant::now();
        let stride = width as usize * 4;
        let source_stride = selected.geometry.width as usize * 4;
        let mut bgra = Vec::with_capacity(stride * height as usize);
        for row in top as usize..(top + height) as usize {
            let offset = row * source_stride + left as usize * 4;
            for rgba in selected.pixels.as_raw()[offset..offset + stride].chunks_exact(4) {
                bgra.extend_from_slice(&[rgba[2], rgba[1], rgba[0], rgba[3]]);
            }
        }
        let diagnostic = diagnose(profile, width, height, stride, &bgra, start, 0);
        selected.checked = Some((zone, profile));
        data.profile = profile;
        data.diagnostic = Some(diagnostic.clone());
        drop(data);
        publish(window.app_handle(), false);
        Ok(diagnostic)
    }
}

#[tauri::command]
pub(super) fn game_session_start(
    window: WebviewWindow,
    zone: Zone,
    profile: Profile,
) -> Result<Status, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = (zone, profile);
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        configuration_window(&window)?;
        let app = window.app_handle();
        let desktop = app.state::<Desktop>();
        let game = &desktop.game;
        let (worker_id, cancel, source, geometry, status) = {
            let mut data = game.data.lock().unwrap();
            if data.phase != Phase::Configuring || data.worker.is_some() {
                return Err(OUTDATED.into());
            }
            let checked = data.selection.as_ref().is_some_and(|selection| {
                selection.expires > Instant::now() && selection.checked == Some((zone, profile))
            });
            if !checked {
                return Err("Проверь выделенную зону перед запуском наблюдения.".into());
            }
            let selected = data.selection.take().ok_or(OUTDATED)?;
            let worker_id = Uuid::new_v4();
            let cancel = desktop.shutdown.child_token();
            data.worker = Some(Worker {
                id: worker_id,
                cancel: cancel.clone(),
                window: selected.window.clone(),
            });
            data.invalidate();
            data.profile = profile;
            data.phase = Phase::Paused;
            data.reason = Some("window_unfocused");
            data.candidates = 0;
            (
                worker_id,
                cancel,
                selected.window,
                selected.geometry,
                data.status(true),
            )
        };
        // Taking the selection above releases the full preview before the worker receives its zone.
        walk::suspend_initiative(app, false);
        publish(app, true);
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let worker_app = handle.clone();
            let result = tokio::task::spawn_blocking(move || {
                run(
                    &worker_app,
                    worker_id,
                    cancel,
                    source,
                    geometry,
                    zone,
                    profile,
                )
            })
            .await
            .unwrap_or(Err("device"));
            worker_finished(&handle, worker_id, result.err());
        });
        Ok(status)
    }
}

#[tauri::command]
pub(super) fn game_session_configure(
    window: WebviewWindow,
    count_results: bool,
    match_id: Option<Uuid>,
    settled: Option<bool>,
) -> Result<Status, String> {
    panel(&window)?;
    if count_results && match_id.is_none() {
        return Err("Для учёта исходов сначала синхронизируй текущий матч.".into());
    }
    let desktop = window.state::<Desktop>();
    let game = &desktop.game;
    let mut data = game.data.lock().unwrap();
    if data.auto_enabled || !data.game_active() || (count_results && data.profile == Profile::WarThunder) {
        return Err(if data.game_active() {
            "Профиль War Thunder доступен для диагностики до проверки на игровых кадрах."
        } else {
            "Игровая сессия выключена."
        }
        .into());
    }
    let settled = settled.unwrap_or(false);
    let match_id = count_results.then_some(match_id).flatten();
    let changed = (data.count_results, data.match_id) != (count_results, match_id);
    if changed {
        data.invalidate();
    }
    data.count_results = count_results;
    data.match_id = match_id;
    data.settled = settled;
    let status = data.status(true);
    drop(data);
    publish(window.app_handle(), false);
    Ok(status)
}

#[tauri::command]
pub(super) fn game_session_pause(
    window: WebviewWindow,
    paused: Option<bool>,
) -> Result<Status, String> {
    panel(&window)?;
    pause(window.app_handle(), paused);
    let desktop = window.state::<Desktop>();
    let game = &desktop.game;
    let status = game
        .data
        .lock()
        .unwrap()
        .status(*game.support.get().unwrap_or(&cfg!(windows)));
    Ok(status)
}

#[tauri::command]
pub(super) fn game_session_stop(window: WebviewWindow) -> Result<Status, String> {
    panel(&window)?;
    stop(window.app_handle(), None);
    let desktop = window.state::<Desktop>();
    let game = &desktop.game;
    let status = game
        .data
        .lock()
        .unwrap()
        .status(*game.support.get().unwrap_or(&cfg!(windows)));
    Ok(status)
}

pub(crate) struct Claim {
    pub(crate) operation_id: Uuid,
    pub(crate) outcome: &'static str,
}

pub(crate) fn claim(
    app: &AppHandle,
    revision: u64,
    candidate_id: &str,
    match_id: Uuid,
) -> Option<Claim> {
    let candidate_id = Uuid::parse_str(candidate_id).ok()?;
    authorised_pending(app, revision, candidate_id, match_id, false, |pending| {
        Claim {
            operation_id: pending.id,
            outcome: pending.outcome,
        }
    })
}

pub(crate) fn remaining_ms(
    app: &AppHandle,
    revision: u64,
    candidate_id: &str,
    match_id: Uuid,
) -> Option<u64> {
    let candidate_id = Uuid::parse_str(candidate_id).ok()?;
    authorised_pending(
        app,
        revision,
        candidate_id,
        match_id,
        true,
        Pending::remaining,
    )
    .flatten()
}

fn authorised_pending<T>(
    app: &AppHandle,
    revision: u64,
    candidate_id: Uuid,
    match_id: Uuid,
    allow_settled: bool,
    read: impl FnOnce(&Pending) -> T,
) -> Option<T> {
    #[cfg(not(windows))]
    {
        let _ = (app, revision, candidate_id, match_id, allow_settled, read);
        None
    }
    #[cfg(windows)]
    {
        let desktop = app.state::<Desktop>();
        if desktop.capture.is_running() || !indicator_available(app, &desktop) {
            return None;
        }
        let data = desktop.game.data.lock().unwrap();
        let pending = data.pending.as_ref()?;
        let window = &data.worker.as_ref()?.window;
        if data.revision != revision
            || data.phase != Phase::Watching
            || !data.count_results
            || (data.settled && !allow_settled)
            || data.match_id != Some(match_id)
            || pending.match_id != Some(match_id)
            || pending.id != candidate_id
            || pending.remaining().is_none()
            || window.foreground_state().ok()?.is_some()
        {
            return None;
        }
        Some(read(pending))
    }
}

#[cfg(windows)]
fn indicator_available(app: &AppHandle, desktop: &Desktop) -> bool {
    if desktop.game.tray_available.load(Ordering::Acquire) {
        return true;
    }
    if desktop.window.lock().unwrap().surface.kind != super::surface::Kind::Settings {
        return false;
    }
    app.get_webview_window("main").is_some_and(|window| {
        window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
    })
}

#[cfg(windows)]
fn diagnose(
    profile: Profile,
    width: u32,
    height: u32,
    stride: usize,
    pixels: &[u8],
    start: Instant,
    dropped: u64,
) -> Diagnostic {
    let (classification, contrast, contrast_suitable) = if profile == Profile::Synthetic {
        let result = classify_bgra(width, height, stride, pixels);
        (
            result.classification,
            result.contrast,
            result.contrast_suitable,
        )
    } else {
        (Classification::Unknown, None, None)
    };
    Diagnostic {
        classification,
        contrast,
        contrast_suitable,
        elapsed_ms: millis(start.elapsed()),
        dropped,
        candidate: None,
        candidates: 0,
    }
}

#[cfg(windows)]
fn worker_finished(app: &AppHandle, worker_id: Uuid, reason: Option<&'static str>) {
    let desktop = app.state::<Desktop>();
    let game = &desktop.game;
    let mut data = game.data.lock().unwrap();
    if data
        .worker
        .as_ref()
        .is_none_or(|worker| worker.id != worker_id)
    {
        return;
    }
    data.worker = None;
    if data.game_active() {
        data.stop(reason);
    }
    drop(data);
    game.idle.notify_one();
    publish(app, true);
}

#[cfg(windows)]
fn capture_policy(
    app: &AppHandle,
    worker_id: Uuid,
    source_pause: Option<&'static str>,
    zone_changed: bool,
) -> Result<Option<(bool, u64)>, &'static str> {
    let desktop = app.state::<Desktop>();
    if !indicator_available(app, &desktop) {
        return Err("no_tray");
    }
    let manual_capture = desktop.capture.is_running();
    let mut data = desktop.game.data.lock().unwrap();
    if !data.game_active()
        || data
            .worker
            .as_ref()
            .is_none_or(|worker| worker.id != worker_id)
    {
        return Ok(None);
    }
    let reason = if zone_changed {
        Some("zone_changed")
    } else if data.user_paused {
        Some("user_paused")
    } else if manual_capture {
        Some("manual_capture")
    } else {
        source_pause
    };
    let phase = if reason.is_some() {
        Phase::Paused
    } else {
        Phase::Watching
    };
    let changed = (data.phase, data.reason) != (phase, reason);
    if changed {
        data.invalidate();
        data.phase = phase;
        data.reason = reason;
    }
    let state = (phase == Phase::Watching, data.revision);
    drop(data);
    if changed {
        publish(app, true);
    }
    Ok(Some(state))
}

#[cfg(windows)]
fn record_diagnostic(
    app: &AppHandle,
    revision: u64,
    mut diagnostic: Diagnostic,
    outcome: Option<Classification>,
    confirmed: Instant,
) {
    let desktop = app.state::<Desktop>();
    let mut data = desktop.game.data.lock().unwrap();
    if data.revision != revision || data.phase != Phase::Watching {
        return;
    }
    let outcome = match outcome {
        Some(Classification::Win) => Some("win"),
        Some(Classification::Loss) => Some("loss"),
        _ => None,
    };
    if let Some(outcome) = outcome {
        data.candidates = data.candidates.saturating_add(1);
        let match_id = data.match_id.filter(|id| {
            data.count_results && !data.settled && data.issued_match.as_ref() != Some(id)
        });
        if let Some(match_id) = match_id {
            data.issued_match = Some(match_id);
        }
        data.pending = Some(Pending {
            id: Uuid::new_v4(),
            match_id,
            outcome,
            confirmed,
        });
    }
    diagnostic.candidates = data.candidates;
    data.diagnostic = Some(diagnostic);
    drop(data);
    publish(app, false);
}

#[cfg(windows)]
fn run(
    app: &AppHandle,
    worker_id: Uuid,
    cancel: CancellationToken,
    source: GameWindow,
    reference: GameGeometry,
    zone: Zone,
    profile: Profile,
) -> Result<(), &'static str> {
    if cancel.is_cancelled() {
        return Ok(());
    }
    let mut capture = GameCapture::start(source, &cancel)?;
    let started = Instant::now();
    let mut detector = Detector::default();
    let mut revision = None;
    let mut last_time: Option<Instant> = None;
    let mut last_frame = 0;
    let mut analysed_frame = 0;
    let mut geometry = reference;
    let mut zone_changed = false;
    let mut dropped = 0u64;
    let mut last_signal = started;
    while !cancel.is_cancelled() {
        let Some((observing, current)) =
            capture_policy(app, worker_id, capture.inspect()?, zone_changed)?
        else {
            break;
        };
        if revision != Some(current) {
            detector.reset();
            revision = Some(current);
            last_signal = Instant::now();
        }
        if observing && last_signal.elapsed() > Duration::from_secs(8) {
            return Err("source_denied");
        }
        let Some(frame) = capture.next_frame() else {
            continue;
        };
        let size = frame.ContentSize().map_err(|_| "device")?;
        let Some(next) = capture.window.geometry(size) else {
            let _ = frame.Close();
            dropped = dropped.saturating_add(1);
            continue;
        };
        if capture.needs_resize(size) || next != geometry {
            let _ = frame.Close();
            capture.resize(size)?;
            geometry = next;
            detector.reset();
            // A title zone can be retained across proportional resizing. A different aspect
            // ratio or an invalid resulting crop requires a new preview and confirmation.
            let reference_aspect = f64::from(reference.width) / f64::from(reference.height);
            let aspect = f64::from(next.width) / f64::from(next.height);
            zone_changed |= (aspect / reference_aspect - 1.0).abs() > 0.015
                || zone.rect(next.width, next.height).is_none();
            let desktop = app.state::<Desktop>();
            let mut data = desktop.game.data.lock().unwrap();
            if data.revision == current {
                data.invalidate();
            }
            drop(data);
            publish(app, false);
            continue;
        }
        let timestamp = frame.SystemRelativeTime().map_err(|_| "device")?.Duration;
        if timestamp <= last_frame
            || !observing
            || last_time.is_some_and(|last| {
                last.elapsed() < FRAME_INTERVAL
                    || timestamp.saturating_sub(analysed_frame)
                        < FRAME_INTERVAL.as_nanos() as i64 / 100
            })
        {
            last_frame = last_frame.max(timestamp);
            let _ = frame.Close();
            dropped = dropped.saturating_add(1);
            continue;
        }
        let Some(rect) = zone.rect(next.width, next.height) else {
            let _ = frame.Close();
            zone_changed = true;
            continue;
        };
        let captured = Instant::now();
        last_frame = timestamp;
        analysed_frame = timestamp;
        last_time = Some(captured);
        last_signal = captured;
        if capture.inspect()?.is_some()
            || cancel.is_cancelled()
            || capture_policy(app, worker_id, None, zone_changed)? != Some((true, current))
        {
            let _ = frame.Close();
            continue;
        }
        let pixels = capture.read(&frame, rect);
        let _ = frame.Close();
        let pixels = pixels?;
        let [_, _, width, height] = rect;
        let diagnostic = diagnose(
            profile,
            width,
            height,
            width as usize * 4,
            &pixels,
            captured,
            dropped,
        );
        if cancel.is_cancelled()
            || capture.inspect()?.is_some()
            || capture_policy(app, worker_id, None, zone_changed)? != Some((true, current))
        {
            continue;
        }
        let outcome = detector.observe(
            millis(captured.duration_since(started)),
            timestamp as u64,
            diagnostic.classification,
        );
        record_diagnostic(app, current, diagnostic, outcome, captured);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_activity_waits_for_stop_after_a_recognized_game_loses_its_target() {
        let mut data = Data { auto_enabled: true, phase: Phase::Paused, ..Data::default() };
        assert!(!data.blocks_desktop_initiative());
        data.assign_auto_game(Some("war_thunder"));
        assert!(data.blocks_desktop_initiative());
        data.user_paused = true;
        data.assign_auto_game(None);
        assert!(data.blocks_desktop_initiative());
        data.stop(None);
        assert!(!data.blocks_desktop_initiative());
    }

    #[test]
    fn physical_crop_limits_four_edges_without_applying_dpi() {
        let zone = Zone {
            x: 0.8,
            y: 0.8,
            width: 0.2,
            height: 0.2,
        };
        assert_eq!(zone.rect(1920, 1080), Some([1536, 864, 384, 216]));
        assert_eq!(zone.rect(2880, 1620), Some([2304, 1296, 576, 324]));
        assert_eq!(Zone { x: -0.01, ..zone }.rect(1920, 1080), None);
        assert_eq!(
            Zone {
                width: f64::NAN,
                ..zone
            }
            .rect(1920, 1080),
            None
        );
        assert_eq!(
            Zone {
                width: 0.205,
                ..zone
            }
            .rect(1920, 1080),
            None
        );
        assert_eq!(Zone { width: 0.0, ..zone }.rect(1920, 1080), None);
        let large = Zone {
            x: 0.0,
            y: 0.0,
            width: 1.0,
            height: 1.0,
        };
        assert_eq!(large.rect(5120, 1440), None);
    }

    #[test]
    fn revision_invalidation_removes_stale_candidate_and_stop_drops_permission() {
        let id = Uuid::new_v4();
        let mut data = Data {
            phase: Phase::Watching,
            count_results: true,
            match_id: Some(id),
            pending: Some(Pending {
                id: Uuid::new_v4(),
                match_id: Some(id),
                outcome: "win",
                confirmed: Instant::now(),
            }),
            ..Data::default()
        };
        assert!(data.status(true).candidate.is_some());
        data.invalidate();
        assert!(data.status(true).candidate.is_none());
        assert!(data.count_results);
        data.stop(Some("window_closed"));
        assert!(data.phase == Phase::Idle);
        assert_eq!(data.status(true).reason, Some("window_closed"));
        assert!(!data.count_results);
        assert!(data.match_id.is_none());
        assert_eq!(data.revision, 2);
    }
}
