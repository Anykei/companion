use super::{Desktop, Mode, WindowState, main_window, on_ui, surface};
use crate::platform::{self, CaptureKind};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::Cursor,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager, State};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const PREVIEW_LIMIT: usize = 2 * 1024 * 1024;
const ATTACHMENT_LIMIT: usize = 6 * 1024 * 1024;
#[cfg(windows)]
const SOURCE_LIFETIME: Duration = Duration::from_secs(90);
const FRAME_LIFETIME: Duration = Duration::from_secs(180);
const FRAME_GONE: &str = "Срок хранения кадра истёк. Сними его снова.";

#[derive(Default)]
pub(super) struct CaptureState {
    inner: Mutex<CaptureData>,
    crop_lock: tokio::sync::Mutex<()>,
    idle: tokio::sync::Notify,
}

#[derive(Default)]
struct CaptureData {
    revision: u64,
    running: Option<Operation>,
    choices: Option<Choices>,
    frame: Option<SavedFrame>,
    cancelled: VecDeque<String>,
}

struct Operation {
    id: String,
    token: CancellationToken,
    return_to: Option<ReturnPoint>,
}

#[derive(Clone, Copy)]
struct ReturnPoint {
    mode: Mode,
    mode_revision: u64,
    surface_revision: u64,
    overlay_visible: bool,
}

impl ReturnPoint {
    fn editor_current(self, window: &WindowState) -> bool {
        self.mode == window.mode.mode && self.mode != Mode::Hidden
            && self.mode_revision == window.mode.revision
            && self.surface_revision == window.surface.revision
            && window.surface.kind.editor()
    }
}

#[cfg(windows)]
struct Choices {
    id: String,
    kind: CaptureKind,
    expires: Instant,
    items: Vec<(String, platform::Candidate)>,
}

#[cfg(not(windows))]
struct Choices {
    id: String,
}

struct SavedFrame {
    id: String,
    pixels: Arc<RgbaImage>,
    expires: Instant,
}

impl CaptureState {
    pub(super) fn invalidate(&self) {
        let mut data = self.inner.lock().unwrap();
        data.revision = data.revision.wrapping_add(1);
        data.choices = None;
        data.frame = None;
        if let Some(operation) = &data.running {
            operation.token.cancel();
        }
    }

    pub(super) fn is_running(&self) -> bool {
        self.inner.lock().unwrap().running.is_some()
    }

    pub(super) async fn wait_until_idle(&self) {
        while self.is_running() {
            self.idle.notified().await;
        }
    }

    fn cancel(&self, id: &str) {
        let mut data = self.inner.lock().unwrap();
        if data.frame.as_ref().is_some_and(|frame| frame.id == id) {
            data.frame = None;
        }
        if data
            .choices
            .as_ref()
            .is_some_and(|choices| choices.id == id)
        {
            data.choices = None;
        }
        if let Some(operation) = &data.running {
            if operation.id == id {
                operation.token.cancel();
            }
        }
        if !data.cancelled.iter().any(|key| key == id) {
            data.cancelled.push_back(id.to_owned());
            if data.cancelled.len() > 32 {
                data.cancelled.pop_front();
            }
        }
    }

    fn current(&self, id: &str, revision: u64, allow_cancelled: bool) -> bool {
        let data = self.inner.lock().unwrap();
        data.revision == revision
            && data.running.as_ref().is_some_and(|operation| {
                operation.id == id && (allow_cancelled || !operation.token.is_cancelled())
            })
    }

    fn finish(&self, id: &str) {
        let mut data = self.inner.lock().unwrap();
        if data
            .running
            .as_ref()
            .is_some_and(|operation| operation.id == id)
        {
            data.running = None;
            self.idle.notify_one();
        }
    }
}

#[derive(Serialize)]
pub(super) struct SourceChoice {
    id: String,
    label: String,
}

fn check_id(id: &str) -> Result<(), String> {
    if id.len() == 36 && Uuid::parse_str(id).is_ok() {
        Ok(())
    } else {
        Err(platform::CANCELLED.into())
    }
}

#[tauri::command]
pub(super) async fn capture_sources(
    app: AppHandle,
    capture_id: String,
    source: CaptureKind,
) -> Result<Vec<SourceChoice>, String> {
    check_id(&capture_id)?;
    #[cfg(not(windows))]
    {
        let _ = (app, source);
        Ok(Vec::new())
    }
    #[cfg(windows)]
    {
        let state = app.state::<Desktop>();
        let revision = state.capture.inner.lock().unwrap().revision;
        let options = tokio::task::spawn_blocking(move || platform::list_sources(source))
            .await
            .map_err(|_| platform::NO_FRAME)??;
        let mut data = state.capture.inner.lock().unwrap();
        if data.revision != revision || data.cancelled.contains(&capture_id) {
            return Err(platform::CANCELLED.into());
        }
        let mut choices = Vec::new();
        let items = options
            .into_iter()
            .map(|candidate| {
                let id = Uuid::new_v4().to_string();
                choices.push(SourceChoice {
                    id: id.clone(),
                    label: candidate.label(),
                });
                (id, candidate)
            })
            .collect();
        data.choices = Some(Choices {
            id: capture_id,
            kind: source,
            expires: Instant::now() + SOURCE_LIFETIME,
            items,
        });
        Ok(choices)
    }
}

#[derive(Serialize)]
pub(super) struct Capture {
    capture_id: String,
    source: CaptureKind,
    width: u32,
    height: u32,
    preview_data_url: String,
    adapter: &'static str,
    source_scale: Option<f64>,
}

struct CaptureLock {
    app: AppHandle,
    id: String,
    revision: u64,
    restore: bool,
}

// Both normal completion and Drop consume this capability. A cancelled OS
// picker may return to its editor. A superseded editor or profile may not.
fn restore(app: &AppHandle, id: &str, revision: u64) -> Result<(), String> {
    let desktop = app.state::<Desktop>();
    let target = desktop.capture.inner.lock().unwrap().running.as_mut()
        .filter(|op| op.id == id).and_then(|op| op.return_to.take());
    let Some(target) = target else { return Ok(()) };
    if desktop.shutdown.is_cancelled() { return Ok(()); }
    let (avatar, editor) = {
        let state = desktop.window.lock().unwrap();
        (target.overlay_visible && state.mode.mode == target.mode
            && matches!(target.mode, Mode::Desktop | Mode::Observe), target.editor_current(&state))
    };
    if avatar {
        if let Some(window) = app.get_webview_window("overlay") {
            window.show().map_err(|error| error.to_string())?;
        }
    }
    if editor && desktop.capture.current(id, revision, true) {
        surface::show_passive(&main_window(app)?).map_err(|error| error.to_string())?;
    }
    Ok(())
}

impl Drop for CaptureLock {
    fn drop(&mut self) {
        let app = self.app.clone();
        let id = self.id.clone();
        let revision = self.revision;
        if self.restore
            && self
                .app
                .run_on_main_thread(move || {
                    let desktop = app.state::<Desktop>();
                    let _ = restore(&app, &id, revision);
                    desktop.capture.finish(&id);
                })
                .is_ok()
        {
            return;
        }
        self.app.state::<Desktop>().capture.finish(&self.id);
    }
}

#[tauri::command]
pub(super) async fn capture_once(
    app: AppHandle,
    capture_id: String,
    source: CaptureKind,
    source_id: Option<String>,
) -> Result<Capture, String> {
    check_id(&capture_id)?;
    let desktop = app.state::<Desktop>();
    let token = desktop.shutdown.child_token();
    let (revision, candidate) = {
        if !desktop.window.lock().unwrap().surface.kind.editor() {
            return Err("Открой поле вопроса, чтобы выбрать источник захвата.".into());
        }
        let mut data = desktop.capture.inner.lock().unwrap();
        if token.is_cancelled() || data.cancelled.contains(&capture_id) {
            return Err(platform::CANCELLED.into());
        }
        if data.running.is_some() {
            return Err("Предыдущий захват ещё завершает работу. Повтори попытку.".into());
        }
        #[cfg(windows)]
        let candidate = {
            let options = data.choices.take().filter(|choices| {
                choices.id == capture_id
                    && choices.kind == source
                    && choices.expires > Instant::now()
            });
            let selection = options
                .and_then(|choices| {
                    choices.items.into_iter().find_map(|(id, item)| {
                        (source_id.as_deref() == Some(id.as_str())).then_some(item)
                    })
                })
                .ok_or("Источник изменился. Открой список источников снова.")?;
            Some(selection)
        };
        #[cfg(not(windows))]
        let candidate = {
            if source_id.is_some() {
                return Err(platform::NO_FRAME.into());
            }
            None
        };
        data.frame = None;
        data.running = Some(Operation {
            id: capture_id.clone(),
            token: token.clone(),
            return_to: None,
        });
        (data.revision, candidate)
    };
    let mut lock = CaptureLock {
        app: app.clone(),
        id: capture_id.clone(),
        revision,
        restore: false,
    };
    let info = platform::capture_info().await;
    if !info.supports(source) {
        return Err(info.detail);
    }
    lock.restore = true;
    let id = capture_id.clone();
    on_ui(&app, move |handle| {
        let desktop = handle.state::<Desktop>();
        let main = main_window(handle)?;
        let overlay = handle.get_webview_window("overlay");
        let visible = overlay.as_ref().is_some_and(|window| window.is_visible().unwrap_or(false));
        if !main.is_visible().unwrap_or(false) || !desktop.capture.current(&id, revision, false) {
            return Err(platform::CANCELLED.into());
        }
        {
            let window = desktop.window.lock().unwrap();
            if window.mode.mode == Mode::Hidden || !window.surface.kind.editor() {
                return Err(platform::CANCELLED.into());
            }
            let mut data = desktop.capture.inner.lock().unwrap();
            let operation = data.running.as_mut().filter(|op| op.id == id && !op.token.is_cancelled())
                .ok_or(platform::CANCELLED)?;
            operation.return_to = Some(ReturnPoint {
                mode: window.mode.mode,
                mode_revision: window.mode.revision,
                surface_revision: window.surface.revision,
                overlay_visible: visible,
            });
        }
        if let Some(overlay) = overlay {
            overlay.hide().map_err(|error| error.to_string())?;
        }
        super::utterance::clear(handle);
        surface::hide(&main).map_err(|error| error.to_string())
    })
    .await?;
    let image = platform::capture_once(source, candidate, token.clone()).await;
    let id = capture_id.clone();
    on_ui(&app, move |handle| restore(handle, &id, revision)).await?;
    lock.restore = false;
    if token.is_cancelled() {
        return Err(platform::CANCELLED.into());
    }
    let frame = image?;
    let adapter = frame.adapter;
    let source_scale = frame.scale;
    let (width, height) = frame.pixels.dimensions();
    let pixels = Arc::new(frame.pixels);
    let preview_data_url = {
        let pixels = Arc::clone(&pixels);
        tokio::task::spawn_blocking(move || preview(&pixels))
            .await
            .map_err(|_| platform::NO_FRAME)??
    };
    {
        let mut data = desktop.capture.inner.lock().unwrap();
        if data.revision != revision || token.is_cancelled() {
            return Err(platform::CANCELLED.into());
        }
        data.frame = Some(SavedFrame {
            id: capture_id.clone(),
            pixels,
            expires: Instant::now() + FRAME_LIFETIME,
        });
    }
    let id = capture_id.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FRAME_LIFETIME).await;
        let desktop = app.state::<Desktop>();
        let mut data = desktop.capture.inner.lock().unwrap();
        if data
            .frame
            .as_ref()
            .is_some_and(|frame| frame.id == id && frame.expires <= Instant::now())
        {
            data.frame = None;
        }
    });
    Ok(Capture {
        capture_id,
        source,
        width,
        height,
        preview_data_url,
        adapter,
        source_scale,
    })
}

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!("data:image/{mime};base64,{}", STANDARD.encode(bytes))
}

fn preview(image: &RgbaImage) -> Result<String, String> {
    let side = (image.width().max(image.height()) * 3 / 4).clamp(1, 1200);
    let reduced =
        DynamicImage::ImageRgba8(image::imageops::thumbnail(image, side, side)).into_rgb8();
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 82)
        .encode_image(&reduced)
        .map_err(|_| platform::NO_FRAME)?;
    if bytes.len() > PREVIEW_LIMIT {
        return Err(platform::NO_FRAME.into());
    }
    Ok(data_url("jpeg", &bytes))
}

#[derive(Clone, Copy, Deserialize)]
pub(super) struct CropRect {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

#[derive(Serialize)]
pub(super) struct Crop {
    url: String,
    bytes: usize,
    width: u32,
    height: u32,
}

fn crop(image: &RgbaImage, rect: CropRect) -> Result<Crop, String> {
    let (width, height) = image.dimensions();
    let CropRect {
        x,
        y,
        width: w,
        height: h,
    } = rect;
    if w == 0 || h == 0 || x >= width || y >= height || w > width - x || h > height - y {
        return Err("Выделенная область выходит за границы кадра.".into());
    }
    let fragment =
        DynamicImage::ImageRgba8(image::imageops::crop_imm(image, x, y, w, h).to_image());
    let mut bytes = Vec::new();
    fragment
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .map_err(|_| platform::NO_FRAME)?;
    let mut mime = "png";
    if bytes.len() > ATTACHMENT_LIMIT {
        bytes.clear();
        let rgb = fragment.into_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
            .encode_image(&rgb)
            .map_err(|_| platform::NO_FRAME)?;
        mime = "jpeg";
    }
    if bytes.len() > ATTACHMENT_LIMIT {
        return Err("Фрагмент больше 6 МиБ. Выдели меньшую область.".into());
    }
    Ok(Crop {
        url: data_url(mime, &bytes),
        bytes: bytes.len(),
        width: w,
        height: h,
    })
}

#[tauri::command]
pub(super) async fn capture_crop(
    state: State<'_, Desktop>,
    capture_id: String,
    rect: CropRect,
) -> Result<Crop, String> {
    check_id(&capture_id)?;
    let _guard = state
        .capture
        .crop_lock
        .try_lock()
        .map_err(|_| "Предыдущий фрагмент ещё готовится.")?;
    let pixels = {
        let data = state.capture.inner.lock().unwrap();
        let frame = data
            .frame
            .as_ref()
            .filter(|frame| frame.id == capture_id && frame.expires > Instant::now())
            .ok_or(FRAME_GONE)?;
        Arc::clone(&frame.pixels)
    };
    let crop = tokio::task::spawn_blocking(move || crop(&pixels, rect))
        .await
        .map_err(|_| platform::NO_FRAME)??;
    let data = state.capture.inner.lock().unwrap();
    if !data
        .frame
        .as_ref()
        .is_some_and(|frame| frame.id == capture_id && frame.expires > Instant::now())
    {
        return Err(FRAME_GONE.into());
    }
    Ok(crop)
}

#[tauri::command]
pub(super) fn capture_cancel(state: State<'_, Desktop>, capture_id: String) -> Result<(), String> {
    check_id(&capture_id)?;
    state.capture.cancel(&capture_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crops_exact_pixels_and_validates_geometry() {
        let buffer = RgbaImage::from_fn(11, 6, |x, y| image::Rgba([x as u8, y as u8, 151, 255]));
        let rect = CropRect {
            x: 2,
            y: 1,
            width: 3,
            height: 2,
        };
        let data = crop(&buffer, rect).unwrap();
        let binary = STANDARD
            .decode(data.url.split_once(',').unwrap().1)
            .unwrap();
        let png = image::load_from_memory_with_format(&binary, ImageFormat::Png)
            .unwrap()
            .to_rgba8();
        assert_eq!((data.width, data.height, data.bytes), (3, 2, binary.len()));
        assert_eq!(*png.get_pixel(2, 1), *buffer.get_pixel(4, 2));
        assert!(
            crop(
                &buffer,
                CropRect {
                    width: u32::MAX,
                    ..rect
                }
            )
            .is_err()
        );
        assert!(crop(&buffer, CropRect { height: 0, ..rect }).is_err());
    }

    #[test]
    fn return_requires_original_editor_generation_and_visible_mode() {
        let mut window = WindowState::default();
        window.mode.mode = Mode::Observe;
        window.mode.revision = 8;
        window.surface.kind = surface::Kind::Compose;
        window.surface.revision = 17;
        let origin = ReturnPoint {
            mode: Mode::Observe, mode_revision: 8, surface_revision: 17, overlay_visible: true,
        };
        assert!(origin.editor_current(&window));
        window.surface.kind = surface::Kind::Closed;
        assert!(!origin.editor_current(&window));
        window.surface.kind = surface::Kind::Compose;
        window.surface.revision += 1;
        assert!(!origin.editor_current(&window));
        window.surface.revision = 17;
        window.mode.mode = Mode::Hidden;
        assert!(!origin.editor_current(&window));
        window.mode.mode = Mode::Observe;
        window.mode.revision += 1;
        assert!(!origin.editor_current(&window));
    }

    #[test]
    fn cancellation_and_mode_changes_invalidate_saved_captures() {
        let state = CaptureState::default();
        let token = CancellationToken::new();
        state.inner.lock().unwrap().running = Some(Operation {
            id: "first".into(),
            token: token.clone(),
            return_to: None,
        });
        state.cancel("stale");
        assert!(!token.is_cancelled());
        state.cancel("first");
        assert!(token.is_cancelled());
        assert!(state.current("first", 0, true));
        assert!(!state.current("first", 0, false));
        state.invalidate();
        assert!(!state.current("first", 0, true));
        state.finish("first");
        assert!(!state.is_running());
    }
}
