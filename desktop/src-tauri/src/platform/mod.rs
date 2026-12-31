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

#[cfg(target_os = "linux")]
pub use adapter::{PortalShortcut, bind_portal_shortcut};
pub use adapter::{
    capture_info, capture_once, click_through_possible, session_description, wayland,
};

pub const FRAME_LIMIT: usize = 24 * 1024 * 1024;
pub const NO_FRAME: &str = "Кадр недоступен. Выбери другое окно или импортируй файл.";
pub const CANCELLED: &str = "Захват отменён.";

pub struct CaptureInfo {
    pub available: bool,
    pub may_save_file: bool,
    pub detail: String,
}

pub struct Frame {
    pub bytes: Vec<u8>,
    pub format: &'static str,
}

pub async fn click_through_possible_async(app: &AppHandle) -> bool {
    let handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    if app
        .run_on_main_thread(move || {
            let _ = send.send(click_through_possible(&handle));
        })
        .is_err()
    {
        return false;
    }
    receive.await.unwrap_or(false)
}

pub fn set_click_through(window: &tauri::WebviewWindow, enabled: bool) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::{ObjectExt, WidgetExt};
        let gtk = window.gtk_window()?;
        if gtk.display().type_().name() == "GdkX11Display" {
            gtk.hide();
            if enabled && !gtk.is_realized() {
                gtk.realize();
            }
            if let Some(native) = gtk.window() {
                // A managed X11 frame can still take input around an empty client region.
                // The small noninteractive overlay needs no window-manager frame.
                native.set_override_redirect(enabled);
                if enabled {
                    native.raise();
                }
            } else if enabled {
                return Err(tauri::Error::WindowNotFound);
            }
        }
        let region = enabled.then(gtk::cairo::Region::create);
        gtk.input_shape_combine_region(region.as_ref());
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    window.set_ignore_cursor_events(enabled)
}

#[cfg(windows)]
pub fn encode_frame(
    pixels: &[u8],
    width: u32,
    height: u32,
    format: image::ExtendedColorType,
) -> Result<Frame, String> {
    use image::{ImageEncoder as _, codecs::png::PngEncoder};
    let mut bytes = Vec::new();
    PngEncoder::new(&mut bytes)
        .write_image(pixels, width, height, format)
        .map_err(|_| NO_FRAME)?;
    if bytes.len() > FRAME_LIMIT {
        return Err("Кадр слишком большой. Выбери окно меньшего размера.".into());
    }
    Ok(Frame {
        bytes,
        format: "png",
    })
}
