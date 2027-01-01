use super::*;
use crate::desktop::game_detector::FrameBounds;

#[cfg(windows)]
use {
    crate::desktop::game_detector::{AutoDetector, AutoEvent, FrameEvidence, locate_bgra},
    std::{
        fs,
        path::{Path, PathBuf},
    },
};

const CATALOG: [(&str, &str); 5] = [
    ("war_thunder", "War Thunder"),
    ("baldurs_gate_3", "Baldur’s Gate 3"),
    ("divinity_original_sin", "Divinity: Original Sin"),
    ("dota_2", "Dota 2"),
    ("league_of_legends", "League of Legends"),
];

#[derive(Serialize)]
pub(crate) struct GameEntry {
    id: &'static str,
    name: &'static str,
    available: bool,
    installed: bool,
    allowed: bool,
    scene_ready: bool,
    recording_ready: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FixtureRequest {
    pid: u32,
    hwnd: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Binding {
    game_id: &'static str,
    epoch: Uuid,
    match_id: Option<Uuid>,
}

#[derive(Clone, Serialize)]
pub(super) struct CandidateView {
    id: Uuid,
    game_id: &'static str,
    epoch: Uuid,
    match_id: Option<Uuid>,
    kind: &'static str,
    outcome: Option<&'static str>,
    remaining_ms: u64,
}

#[derive(Serialize)]
pub(crate) struct AutoPreview {
    data_url: String,
    width: u32,
    height: u32,
    bounds: Option<PreviewBounds>,
}

#[derive(Serialize)]
struct PreviewBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[cfg(windows)]
pub(super) struct PreviewRequest {
    id: Uuid,
    result: tokio::sync::oneshot::Sender<AutoPreview>,
}

pub(super) struct Pending {
    id: Uuid,
    binding: Binding,
    outcome: Option<&'static str>,
    confirmed: Instant,
    claimed: bool,
}

impl Pending {
    pub(super) fn view(&self) -> Option<CandidateView> {
        let remaining = CANDIDATE_LIFETIME.checked_sub(self.confirmed.elapsed())?;
        (remaining.as_millis() > 0).then_some(CandidateView {
            id: self.id,
            game_id: self.binding.game_id,
            epoch: self.binding.epoch,
            match_id: self.binding.match_id,
            kind: self.kind(),
            outcome: self.outcome,
            remaining_ms: millis(remaining),
        })
    }

    fn kind(&self) -> &'static str {
        if self.outcome.is_some() {
            "result"
        } else {
            "start"
        }
    }
}

#[cfg(windows)]
pub(super) struct Job {
    id: Uuid,
    pub(super) cancel: CancellationToken,
    allowed_war_thunder: bool,
}

pub(crate) struct AutoClaim {
    pub(crate) operation_id: Uuid,
    pub(crate) game_id: &'static str,
    pub(crate) kind: &'static str,
    pub(crate) epoch: Uuid,
    pub(crate) match_id: Option<Uuid>,
    pub(crate) outcome: Option<&'static str>,
}

#[cfg(windows)]
fn client_path(app: &AppHandle) -> Result<PathBuf, String> {
    let local = std::env::var_os("COMPANION_DATA_DIR")
        .filter(|path| !path.is_empty())
        .map_or_else(
            || {
                app.path()
                    .app_config_dir()
                    .map_err(|error| error.to_string())
            },
            |path| Ok(path.into()),
        )?;
    Ok(local.join("approved-game-windows.json"))
}

#[cfg(windows)]
fn approved_client(app: &AppHandle) -> Option<platform::ApprovedClient> {
    let path = client_path(app).ok()?;
    if fs::metadata(&path).ok()?.len() > 8192 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn catalog(app: &AppHandle) -> Vec<GameEntry> {
    #[cfg(windows)]
    let (installed, allowed) = {
        let installed = approved_client(app).is_some();
        let desktop = app.state::<Desktop>();
        let data = desktop.game.data.lock().unwrap();
        (
            installed,
            data.auto_enabled
                && data
                    .auto_job
                    .as_ref()
                    .is_some_and(|job| job.allowed_war_thunder),
        )
    };
    #[cfg(not(windows))]
    let (installed, allowed) = {
        let _ = app;
        (false, false)
    };
    CATALOG
        .into_iter()
        .map(|(id, name)| GameEntry {
            id,
            name,
            available: id == "war_thunder" && cfg!(windows),
            installed: installed && id == "war_thunder",
            allowed: allowed && id == "war_thunder",
            scene_ready: false,
            recording_ready: false,
        })
        .collect()
}

#[tauri::command]
pub(crate) fn game_auto_catalog(window: WebviewWindow) -> Result<Vec<GameEntry>, String> {
    panel(&window)?;
    Ok(catalog(window.app_handle()))
}

#[tauri::command]
pub(crate) async fn game_auto_authorize(
    window: WebviewWindow,
    game_id: String,
    executable_path: String,
) -> Result<Vec<GameEntry>, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = (game_id, executable_path);
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        configuration_window(&window)?;
        if game_id != "war_thunder" || executable_path.len() > 32_768 {
            return Err("Для этой игры ещё нет проверяемой установки Windows.".into());
        }
        let destination = client_path(window.app_handle())?;
        let result = tokio::task::spawn_blocking(move || {
            let client = platform::approve_client(Path::new(&executable_path))?;
            let bytes =
                serde_json::to_vec(&client).map_err(|_| "Не удалось записать разрешение.")?;
            let parent = destination
                .parent()
                .ok_or("Каталог разрешений недоступен.")?;
            fs::create_dir_all(parent).map_err(|_| "Каталог разрешений недоступен.")?;
            let writing = destination.with_extension(format!("{}.tmp", Uuid::new_v4()));
            let result = fs::write(&writing, bytes).and_then(|_| fs::rename(&writing, destination));
            if result.is_err() {
                let _ = fs::remove_file(writing);
            }
            result.map_err(|_| "Не удалось сохранить разрешение.")
        })
        .await
        .map_err(|_| "Проверка установленного клиента прервана.")?;
        result?;
        Ok(catalog(window.app_handle()))
    }
}

#[tauri::command]
pub(crate) async fn game_auto_start(
    window: WebviewWindow,
    allowed_games: Vec<String>,
    fixture: Option<FixtureRequest>,
) -> Result<Status, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = (allowed_games, fixture);
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        let app = window.app_handle();
        let desktop = app.state::<Desktop>();
        let game = &desktop.game;
        if !*game
            .support
            .get_or_init(|| async { platform::capture_info().await.window })
            .await
        {
            return Err(NOT_SUPPORTED.into());
        }
        if allowed_games.len() > CATALOG.len()
            || allowed_games
                .iter()
                .any(|id| !CATALOG.iter().any(|(game_id, _)| id == game_id))
        {
            return Err("В списке разрешений есть неизвестная игра.".into());
        }
        let fixture = match fixture {
            None => None,
            Some(fixture)
                if cfg!(debug_assertions)
                    && std::env::var("COMPANION_GAME_TEST_FIXTURE").as_deref() == Ok("1")
                    && std::env::var_os("COMPANION_DATA_DIR")
                        .is_some_and(|dir| !dir.is_empty())
                    && fixture.hwnd != 0
                    && fixture.pid != 0 =>
            {
                Some(platform::FixtureTarget {
                    pid: fixture.pid,
                    hwnd: fixture.hwnd,
                })
            }
            Some(_) => {
                return Err(
                    "Тестовое окно доступно только в изолированном отладочном режиме.".into(),
                );
            }
        };
        let allow_war_thunder = allowed_games.iter().any(|id| id == "war_thunder");
        let approved = allow_war_thunder.then(|| approved_client(app)).flatten();
        let id = Uuid::new_v4();
        let cancel = desktop.shutdown.child_token();
        let status = {
            let mut data = game.data.lock().unwrap();
            if data.auto_enabled {
                return Ok(data.status(true));
            }
            if data.auto_job.is_some() || data.worker.is_some() || data.preview_job.is_some() {
                return Err("Предыдущее наблюдение ещё завершает работу.".into());
            }
            data.stop(None);
            data.auto_enabled = true;
            data.phase = Phase::Paused;
            data.reason = Some("waiting_game");
            data.candidates = 0;
            data.auto_job = Some(Job {
                id,
                cancel: cancel.clone(),
                allowed_war_thunder: allow_war_thunder,
            });
            data.status(true)
        };
        publish(app, true);
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let worker_app = handle.clone();
            let result = tokio::task::spawn_blocking(move || {
                run(
                    &worker_app,
                    id,
                    &cancel,
                    approved.as_ref(),
                    fixture.as_ref(),
                )
            })
            .await
            .unwrap_or(Err("device"));
            finished(&handle, id, result.err());
        });
        Ok(status)
    }
}

#[tauri::command]
pub(crate) fn game_auto_stop(window: WebviewWindow) -> Result<Status, String> {
    game_session_stop(window)
}

#[tauri::command]
pub(crate) async fn game_auto_preview(window: WebviewWindow) -> Result<AutoPreview, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    return Err(NOT_SUPPORTED.into());
    #[cfg(windows)]
    {
        let desktop = window.state::<Desktop>();
        let id = Uuid::new_v4();
        let (sender, receiver) = tokio::sync::oneshot::channel();
        {
            let mut data = desktop.game.data.lock().unwrap();
            if !data.auto_enabled || data.auto_preview.is_some() {
                return Err(
                    "Включи распознавание игр и подожди окончания текущего предпросмотра.".into(),
                );
            }
            data.auto_preview = Some(PreviewRequest { id, result: sender });
        }
        let result = tokio::time::timeout(Duration::from_secs(10), receiver).await;
        if let Ok(Ok(preview)) = result {
            return Ok(preview);
        }
        let mut data = desktop.game.data.lock().unwrap();
        if data
            .auto_preview
            .as_ref()
            .is_some_and(|request| request.id == id)
        {
            data.auto_preview = None;
        }
        Err("Для предпросмотра вернись к подтверждённому игровому окну.".into())
    }
}

#[tauri::command]
pub(crate) fn game_auto_configure(
    window: WebviewWindow,
    count_results: bool,
    game_id: String,
    epoch: Option<Uuid>,
    match_id: Option<Uuid>,
    candidate_id: Option<Uuid>,
) -> Result<Status, String> {
    panel(&window)?;
    #[cfg(not(windows))]
    {
        let _ = (count_results, game_id, epoch, match_id, candidate_id);
        return Err(NOT_SUPPORTED.into());
    }
    #[cfg(windows)]
    {
        let desktop = window.state::<Desktop>();
        let mut data = desktop.game.data.lock().unwrap();
        if !data.auto_enabled {
            return Err("Распознавание игр выключено.".into());
        }
        if count_results && (game_id != "synthetic" || data.auto_game != Some("synthetic")) {
            return Err(
                "Автоматический учёт доступен только для проверенного тестового профиля.".into(),
            );
        }
        let binding = if count_results {
            Some(Binding {
                game_id: "synthetic",
                epoch: epoch.ok_or("Не получена эпоха профиля.")?,
                match_id,
            })
        } else {
            None
        };
        let verified_new_match =
            binding
                .zip(data.auto_pending.as_ref())
                .is_some_and(|(next, pending)| {
                    pending.view().is_some()
                        && pending.claimed
                        && pending.outcome.is_none()
                        && candidate_id == Some(pending.id)
                        && next.epoch == pending.binding.epoch
                        && next.game_id == pending.binding.game_id
                        && next.match_id.is_some()
                        && next.match_id != pending.binding.match_id
                });
        if verified_new_match {
            data.auto_pending = None;
            data.auto_round = match_id;
        } else if (data.count_results, data.auto_binding) != (count_results, binding) {
            data.invalidate();
        }
        data.count_results = count_results;
        data.auto_binding = binding;
        let status = data.status(true);
        drop(data);
        publish(window.app_handle(), false);
        Ok(status)
    }
}

pub(crate) fn claim_auto(app: &AppHandle, revision: u64, candidate_id: &str) -> Option<AutoClaim> {
    #[cfg(not(windows))]
    {
        let _ = (app, revision, candidate_id);
        None
    }
    #[cfg(windows)]
    {
        let desktop = app.state::<Desktop>();
        if desktop.capture.is_running() || !indicator_available(app, &desktop) {
            return None;
        }
        let candidate_id = Uuid::parse_str(candidate_id).ok()?;
        let mut data = desktop.game.data.lock().unwrap();
        let candidate = trusted_pending(&mut data, revision, candidate_id)?;
        candidate.claimed = true;
        Some(AutoClaim {
            operation_id: candidate.id,
            game_id: candidate.binding.game_id,
            kind: candidate.kind(),
            epoch: candidate.binding.epoch,
            match_id: candidate.binding.match_id,
            outcome: candidate.outcome,
        })
    }
}

pub(crate) fn remaining_auto_ms(app: &AppHandle, revision: u64, candidate_id: &str) -> Option<u64> {
    #[cfg(not(windows))]
    {
        let _ = (app, revision, candidate_id);
        None
    }
    #[cfg(windows)]
    {
        let desktop = app.state::<Desktop>();
        if desktop.capture.is_running() || !indicator_available(app, &desktop) {
            return None;
        }
        let mut data = desktop.game.data.lock().unwrap();
        let candidate = trusted_pending(&mut data, revision, Uuid::parse_str(candidate_id).ok()?)?;
        Some(candidate.view()?.remaining_ms)
    }
}

#[cfg(windows)]
fn trusted_pending(data: &mut Data, revision: u64, candidate_id: Uuid) -> Option<&mut Pending> {
    if !data.auto_enabled
        || !data.count_results
        || data.phase != Phase::Watching
        || data.revision != revision
        || data.auto_game != Some("synthetic")
        || data
            .worker
            .as_ref()?
            .window
            .foreground_state()
            .ok()?
            .is_some()
    {
        return None;
    }
    let pending = data.auto_pending.as_mut()?;
    let same_result = pending.outcome.is_none_or(|outcome| {
        use crate::desktop::game_detector::GameScene;
        let expected = if outcome == "win" { Classification::Win } else { Classification::Loss };
        data.auto_scene == Some(GameScene::Result)
            && data.diagnostic.as_ref().is_some_and(|sample| sample.classification == expected)
    });
    (same_result && pending.id == candidate_id
        && data.auto_binding == Some(pending.binding)
        && pending.view().is_some())
    .then_some(pending)
}

#[cfg(windows)]
fn finished(app: &AppHandle, worker_id: Uuid, reason: Option<&'static str>) {
    let desktop = app.state::<Desktop>();
    let game = &desktop.game;
    let mut data = game.data.lock().unwrap();
    if data.auto_job.as_ref().is_none_or(|job| job.id != worker_id) {
        return;
    }
    data.auto_job = None;
    data.worker = None;
    if data.auto_enabled {
        data.stop(reason);
    }
    drop(data);
    game.idle.notify_one();
    publish(app, true);
}

#[cfg(windows)]
fn wait_state(app: &AppHandle) -> Result<Option<&'static str>, &'static str> {
    let desktop = app.state::<Desktop>();
    if !indicator_available(app, &desktop) {
        return Ok(Some("no_tray"));
    }
    if desktop.capture.is_running() {
        return Ok(Some("manual_capture"));
    }
    let data = desktop.game.data.lock().unwrap();
    Ok(data.user_paused.then_some("user_paused"))
}

#[cfg(windows)]
fn update_source(
    app: &AppHandle,
    game_id: Option<&'static str>,
    phase: Phase,
    reason: Option<&'static str>,
) -> Option<u64> {
    let desktop = app.state::<Desktop>();
    let mut data = desktop.game.data.lock().unwrap();
    if !data.auto_enabled {
        return None;
    }
    let change = (data.auto_game, data.phase, data.reason) != (game_id, phase, reason);
    if change {
        data.invalidate();
        if data.auto_game != game_id {
            data.auto_binding = None;
            data.count_results = false;
        }
        data.assign_auto_game(game_id);
        data.source_name = match game_id {
            Some("synthetic") => Some("Синтетический стенд".into()),
            Some("war_thunder") => Some("War Thunder".into()),
            _ => None,
        };
        data.profile = match game_id {
            Some("synthetic") => Profile::Synthetic,
            _ => Profile::WarThunder,
        };
        data.phase = phase;
        data.reason = reason;
    }
    let revision = data.revision;
    let newly_detected = change && game_id.is_some();
    drop(data);
    if change {
        if newly_detected {
            walk::suspend_initiative(app, false);
        }
        publish(app, true);
    }
    Some(revision)
}

#[cfg(windows)]
fn run(
    app: &AppHandle,
    id: Uuid,
    cancel: &CancellationToken,
    approved: Option<&platform::ApprovedClient>,
    fixture: Option<&platform::FixtureTarget>,
) -> Result<(), &'static str> {
    let mut found = None::<(platform::AutoTarget, Instant)>;
    while !cancel.is_cancelled() {
        let target = match wait_state(app)? {
            Some(reason) => {
                update_source(app, None, Phase::Paused, Some(reason));
                Ok(None)
            }
            None => platform::inspect_foreground(approved, fixture),
        };
        match target {
            Ok(Some(target)) => {
                if found
                    .as_ref()
                    .is_none_or(|(previous, _)| !previous.same(&target))
                {
                    found = Some((target, Instant::now()));
                    update_source(app, None, Phase::Paused, Some("waiting_game"));
                } else if found
                    .as_ref()
                    .is_some_and(|(_, since)| since.elapsed() >= Duration::from_secs(1))
                {
                    if target.game_id == "synthetic" {
                        match target.open() {
                            Ok(window) => {
                                let result = watch(app, id, cancel, window);
                                let desktop = app.state::<Desktop>();
                                desktop.game.data.lock().unwrap().worker = None;
                                if result == Err("locked") {
                                    return result;
                                }
                                update_source(
                                    app,
                                    None,
                                    Phase::Paused,
                                    Some(result.err().unwrap_or("waiting_game")),
                                );
                                found = None;
                            }
                            Err(reason) => {
                                update_source(app, None, Phase::Paused, Some(reason));
                                found = None;
                            }
                        }
                    } else {
                        update_source(
                            app,
                            Some(target.game_id),
                            Phase::Paused,
                            Some("profile_unverified"),
                        );
                    }
                }
            }
            Ok(None) => {
                found = None;
                let reason = wait_state(app)?.unwrap_or("waiting_game");
                update_source(app, None, Phase::Paused, Some(reason));
            }
            Err("locked") => return Err("locked"),
            Err(reason) => {
                found = None;
                update_source(app, None, Phase::Paused, Some(reason));
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

#[cfg(windows)]
fn current_revision(app: &AppHandle, id: Uuid) -> Option<u64> {
    let desktop = app.state::<Desktop>();
    let data = desktop.game.data.lock().unwrap();
    (data.auto_enabled
        && data.phase == Phase::Watching
        && data.auto_job.as_ref().is_some_and(|worker| worker.id == id))
    .then_some(data.revision)
}

#[cfg(windows)]
fn record(
    app: &AppHandle,
    revision: u64,
    evidence: FrameEvidence,
    event: Option<AutoEvent>,
    taken: Instant,
    dropped: u64,
) {
    let desktop = app.state::<Desktop>();
    let mut data = desktop.game.data.lock().unwrap();
    if !data.auto_enabled || data.revision != revision || data.phase != Phase::Watching {
        return;
    }
    let scene_changed = data.auto_scene != Some(evidence.scene);
    data.auto_scene = Some(evidence.scene);
    data.auto_bounds = evidence.bounds;
    let mut candidate = None;
    if let Some(event) = event {
        match event {
            AutoEvent::Started => {
                data.auto_round = None;
                data.auto_pending =
                    data.auto_binding
                        .filter(|_| data.count_results)
                        .map(|binding| Pending {
                            id: Uuid::new_v4(),
                            binding,
                            outcome: None,
                            confirmed: taken,
                            claimed: false,
                        });
            }
            AutoEvent::Outcome(Classification::Win | Classification::Loss) => {
                let outcome = if evidence.classification == Classification::Win {
                    "win"
                } else {
                    "loss"
                };
                candidate = Some(outcome);
                data.candidates = data.candidates.saturating_add(1);
                data.auto_pending = data
                    .auto_binding
                    .filter(|binding| {
                        data.count_results
                            && data.auto_round.is_some()
                            && data.auto_round == binding.match_id
                    })
                    .map(|binding| Pending {
                        id: Uuid::new_v4(),
                        binding,
                        outcome: candidate,
                        confirmed: taken,
                        claimed: false,
                    });
                data.auto_round = None;
            }
            _ => {}
        }
    }
    data.diagnostic = Some(Diagnostic {
        classification: evidence.classification,
        contrast: evidence.contrast,
        contrast_suitable: None,
        elapsed_ms: millis(taken.elapsed()),
        dropped,
        candidate: candidate.or_else(|| data.diagnostic.as_ref().and_then(|value| value.candidate)),
        candidates: data.candidates,
    });
    drop(data);
    publish(app, scene_changed);
}

#[cfg(windows)]
fn make_preview(
    app: &AppHandle,
    id: Uuid,
    revision: u64,
    width: u32,
    height: u32,
    pixels: Vec<u8>,
    bounds: Option<FrameBounds>,
) {
    let desktop = app.state::<Desktop>();
    let request = {
        let mut data = desktop.game.data.lock().unwrap();
        (data.revision == revision && data.phase == Phase::Watching)
            .then(|| data.auto_preview.take())
            .flatten()
    };
    let Some(request) = request else { return };
    let Some(mut image) = RgbaImage::from_raw(width, height, pixels) else {
        return;
    };
    for pixel in image.pixels_mut() {
        pixel.0.swap(0, 2);
        pixel.0[3] = 255;
    }
    let scale = (1000.0 / f64::from(width))
        .min(640.0 / f64::from(height))
        .min(1.0);
    let thumbnail_width = (f64::from(width) * scale).round().max(1.0) as u32;
    let thumbnail_height = (f64::from(height) * scale).round().max(1.0) as u32;
    let preview = image::imageops::thumbnail(&image, thumbnail_width, thumbnail_height);
    let mut jpeg = Vec::new();
    if JpegEncoder::new_with_quality(&mut jpeg, 76)
        .encode_image(&DynamicImage::ImageRgba8(preview).into_rgb8())
        .is_err()
    {
        return;
    }
    if current_revision(app, id) != Some(revision) {
        return;
    }
    let bounds = bounds.map(|bounds| PreviewBounds {
        x: f64::from(bounds.x) / f64::from(width),
        y: f64::from(bounds.y) / f64::from(height),
        width: f64::from(bounds.width) / f64::from(width),
        height: f64::from(bounds.height) / f64::from(height),
    });
    let _ = request.result.send(AutoPreview {
        data_url: format!("data:image/jpeg;base64,{}", STANDARD.encode(jpeg)),
        width: thumbnail_width,
        height: thumbnail_height,
        bounds,
    });
}

#[cfg(windows)]
fn watch(
    app: &AppHandle,
    id: Uuid,
    cancel: &CancellationToken,
    window: GameWindow,
) -> Result<(), &'static str> {
    if cancel.is_cancelled() {
        return Ok(());
    }
    let mut capture = GameCapture::start(window.clone(), cancel)?;
    let desktop = app.state::<Desktop>();
    {
        let mut data = desktop.game.data.lock().unwrap();
        if !data.auto_enabled || cancel.is_cancelled() {
            return Ok(());
        }
        data.worker = Some(Worker {
            id,
            cancel: cancel.clone(),
            window,
        });
    }
    update_source(app, Some("synthetic"), Phase::Watching, None);
    let began = Instant::now();
    let mut detector = AutoDetector::default();
    let mut revision = None;
    let mut geometry = None;
    let mut last_time: Option<Instant> = None;
    let mut last_sample: Option<i64> = None;
    let mut last_seen = 0i64;
    let mut last_signal = began;
    let mut dropped = 0u64;
    while !cancel.is_cancelled() {
        if wait_state(app)?.is_some() || capture.inspect()?.is_some() {
            break;
        }
        let Some(current) = current_revision(app, id) else {
            break;
        };
        if revision != Some(current) {
            detector.reset();
            revision = Some(current);
        }
        if last_signal.elapsed() > Duration::from_secs(8) {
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
        if capture.needs_resize(size) || geometry.is_some_and(|geometry| geometry != next) {
            let _ = frame.Close();
            capture.resize(size)?;
            geometry = Some(next);
            let mut data = desktop.game.data.lock().unwrap();
            if data.revision == current {
                data.invalidate();
            }
            drop(data);
            publish(app, false);
            continue;
        }
        geometry = Some(next);
        let timestamp = frame.SystemRelativeTime().map_err(|_| "device")?.Duration;
        let now = Instant::now();
        if timestamp <= last_seen
            || last_time.is_some_and(|last| now.duration_since(last) < FRAME_INTERVAL)
            || last_sample
                .is_some_and(|last| timestamp - last < FRAME_INTERVAL.as_nanos() as i64 / 100)
        {
            last_seen = last_seen.max(timestamp);
            let _ = frame.Close();
            dropped = dropped.saturating_add(1);
            continue;
        }
        if u64::from(next.width) * u64::from(next.height) > 8_500_000 {
            return Err("frame_too_large");
        }
        last_seen = timestamp;
        last_signal = now;
        last_time = Some(now);
        last_sample = Some(timestamp);
        if cancel.is_cancelled() || wait_state(app)?.is_some() || capture.inspect()?.is_some() {
            let _ = frame.Close();
            break;
        }
        if current_revision(app, id) != Some(current) {
            let _ = frame.Close();
            continue;
        }
        let bytes = capture.read(&frame, [0, 0, next.width, next.height]);
        let _ = frame.Close();
        let bytes = bytes?;
        let evidence = locate_bgra(next.width, next.height, next.width as usize * 4, &bytes);
        if cancel.is_cancelled() || wait_state(app)?.is_some() || capture.inspect()?.is_some() {
            break;
        }
        if current_revision(app, id) != Some(current) {
            continue;
        }
        let event = detector.observe(
            millis(now.duration_since(began)),
            timestamp as u64,
            evidence,
        );
        record(app, current, evidence, event, now, dropped);
        make_preview(
            app,
            id,
            current,
            next.width,
            next.height,
            bytes,
            evidence.bounds,
        );
    }
    Ok(())
}
