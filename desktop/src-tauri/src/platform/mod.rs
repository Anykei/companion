use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod adapter;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod adapter;
#[cfg(target_os = "windows")]
#[path = "windows.rs"]
mod adapter;

#[cfg(windows)]
pub use adapter::{
    ApprovedClient, AutoTarget, Candidate, FixtureTarget, GameCapture, GameGeometry, GameWindow,
    approve_client, game_preview, inspect_foreground, list_sources,
};
#[cfg(windows)]
pub(crate) use adapter::input_desktop;
#[cfg(target_os = "linux")]
pub use adapter::{PortalShortcut, bind_portal_shortcut};
pub use adapter::{capture_info, capture_once, session_description, wayland};

#[cfg(not(windows))]
pub struct Candidate;
#[cfg(not(windows))]
pub const FRAME_LIMIT: usize = 164 * 1024 * 1024;
pub const NO_FRAME: &str = "Кадр недоступен. Выбери другое окно или импортируй файл.";
pub const CANCELLED: &str = "Захват отменён.";

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureKind {
    Window,
    Display,
}

pub struct CaptureInfo {
    pub window: bool,
    pub display: bool,
    pub requires_source: bool,
    pub detail: String,
}

impl CaptureInfo {
    pub fn supports(&self, source: CaptureKind) -> bool {
        match source {
            CaptureKind::Window => self.window,
            CaptureKind::Display => self.display,
        }
    }
}

pub struct Frame {
    pub pixels: image::RgbaImage,
    pub adapter: &'static str,
    pub scale: Option<f64>,
}

pub fn valid_dimensions(width: u32, height: u32) -> bool {
    (1..=16_384).contains(&width)
        && (1..=16_384).contains(&height)
        && u64::from(width) * u64::from(height) <= 40_000_000
}

#[cfg(not(windows))]
pub fn decode_png(bytes: &[u8]) -> Result<image::RgbaImage, String> {
    if bytes.is_empty() || bytes.len() > FRAME_LIMIT {
        return Err(NO_FRAME.into());
    }
    let mut image =
        image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(160_000_000);
    image.limits(limits);
    let decoded = image.decode().map_err(|_| NO_FRAME)?;
    if !valid_dimensions(decoded.width(), decoded.height()) {
        return Err(NO_FRAME.into());
    }
    Ok(decoded.into_rgba8())
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayCapability {
    #[default]
    Unverified,
    Unavailable,
    Supported,
    Configured,
}

#[derive(Clone, Copy, Default, Serialize)]
pub struct OverlaySupport {
    pub transparency: OverlayCapability,
    pub topmost: OverlayCapability,
    pub click_through: OverlayCapability,
    pub selective_input: OverlayCapability,
}

impl OverlaySupport {
    pub fn can_observe(self) -> bool {
        self.transparency == OverlayCapability::Supported
            && self.topmost == OverlayCapability::Supported
            && self.click_through == OverlayCapability::Supported
    }
}

pub async fn overlay_support_async(app: &AppHandle) -> OverlaySupport {
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            let _ = send.send(adapter::overlay_support(&handle));
        })
        .is_err()
    {
        return OverlaySupport::default();
    }
    receive.await.unwrap_or_default()
}

pub fn overlay_support(app: &AppHandle) -> OverlaySupport {
    adapter::overlay_support(app)
}

pub fn selective_overlay_input(app: &AppHandle) -> bool {
    let support = overlay_support(app);
    cfg!(any(windows, target_os = "linux")) && !wayland() && support.can_observe()
}

/// Shape the native input surface using WebView coordinates. The caller has
/// verified the mode and will switch back to full pass-through on failure.
pub fn set_overlay_input(
    window: &tauri::WebviewWindow,
    rectangles: &[[i32; 4]],
) -> Result<(), String> {
    #[cfg(windows)]
    {
        return adapter::set_overlay_input(window, rectangles);
    }
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::{ObjectExt, WidgetExt};
        let gtk = window.gtk_window().map_err(|error| error.to_string())?;
        if gtk.display().type_().name() != "GdkX11Display" {
            return Err("В этом сеансе недоступна область ввода по силуэту.".into());
        }
        let region = gtk::cairo::Region::create();
        for &[x, y, width, height] in rectangles {
            region
                .union_rectangle(&gtk::cairo::RectangleInt::new(x, y, width, height))
                .map_err(|error| error.to_string())?;
        }
        gtk.input_shape_combine_region(Some(&region));
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (window, rectangles);
        Err("Для этой платформы область ввода по силуэту пока недоступна.".into())
    }
}

pub fn enable_overlay_passthrough(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::{ObjectExt, WidgetExt};
        let gtk = window.gtk_window()?;
        if gtk.display().type_().name() == "GdkX11Display" {
            gtk.hide();
            if !gtk.is_realized() {
                gtk.realize();
            }
            let native = gtk.window().ok_or(tauri::Error::WindowNotFound)?;
            // A managed X11 frame can take input around an empty client region.
            native.set_override_redirect(true);
            native.raise();
            gtk.input_shape_combine_region(Some(&gtk::cairo::Region::create()));
            return Ok(());
        }
        Err(tauri::Error::WindowNotFound)
    }
    #[cfg(not(target_os = "linux"))]
    {
        window.set_ignore_cursor_events(true)?;
        #[cfg(windows)]
        adapter::clear_overlay_input(window);
        Ok(())
    }
}
