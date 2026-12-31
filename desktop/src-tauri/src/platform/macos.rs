use super::{
    CANCELLED, Candidate, CaptureInfo, CaptureKind, FRAME_LIMIT, Frame, NO_FRAME, decode_png,
};
use crate::service::bundled_binary;
use std::{process::Stdio, time::Duration};
use tauri::AppHandle;
use tokio::{io::AsyncReadExt as _, process::Command, time::timeout};
use tokio_util::sync::CancellationToken;

pub fn wayland() -> bool {
    false
}
pub fn session_description() -> String {
    "AppKit · WKWebView".into()
}
pub fn overlay_support(_: &AppHandle) -> super::OverlaySupport {
    use super::{OverlayCapability, OverlaySupport};
    OverlaySupport {
        transparency: OverlayCapability::Supported,
        topmost: OverlayCapability::Supported,
        click_through: OverlayCapability::Supported,
        selective_input: OverlayCapability::Unavailable,
    }
}

pub async fn capture_info() -> CaptureInfo {
    static AVAILABLE: tokio::sync::OnceCell<bool> = tokio::sync::OnceCell::const_new();
    let available = *AVAILABLE
        .get_or_init(|| async {
            if let Ok(path) = bundled_binary("companion-capture") {
                path.is_file()
                    && timeout(
                        Duration::from_secs(2),
                        Command::new(path)
                            .arg("--probe")
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .kill_on_drop(true)
                            .status(),
                    )
                    .await
                    .is_ok_and(|status| status.is_ok_and(|status| status.success()))
            } else {
                false
            }
        })
        .await;
    CaptureInfo {
        window: available,
        display: available,
        requires_source: false,
        detail: if available {
            "ScreenCaptureKit · окно или дисплей"
        } else {
            "ScreenCaptureKit недоступен. Можно импортировать файл или вставить изображение."
        }
        .into(),
    }
}

pub async fn capture_once(
    source: CaptureKind,
    _: Option<Candidate>,
    token: CancellationToken,
) -> Result<Frame, String> {
    let path = bundled_binary("companion-capture")?;
    let mut child = Command::new(path)
        .arg(match source {
            CaptureKind::Window => "window",
            CaptureKind::Display => "display",
        })
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| NO_FRAME)?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or(NO_FRAME)?
        .take(FRAME_LIMIT as u64 + 9);
    let wait = async {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await.map_err(|_| NO_FRAME)?;
        if bytes.len() > FRAME_LIMIT + 8 {
            return Err(NO_FRAME);
        }
        let status = child.wait().await.map_err(|_| NO_FRAME)?;
        match status.code() {
            Some(0) if bytes.len() > 8 => Ok(bytes),
            Some(2) => Err(CANCELLED),
            Some(3) => Err(
                "Доступ к записи экрана отклонён. Открой настройки конфиденциальности macOS или импортируй файл.",
            ),
            Some(4) => Err("Истекло время захвата."),
            _ => Err(NO_FRAME),
        }
    };
    let result = tokio::select! {
        _ = token.cancelled() => Ok(Err(CANCELLED)),
        result = timeout(Duration::from_secs(86), wait) => result,
    };
    if !matches!(result, Ok(Ok(_))) {
        let _ = child.kill().await;
    }
    let bytes = result.map_err(|_| "Истекло время захвата.")??;
    tokio::task::spawn_blocking(move || {
        let value = f64::from_le_bytes(bytes[..8].try_into().map_err(|_| NO_FRAME)?);
        let scale = (value.is_finite() && value > 0.0).then_some(value);
        let pixels = decode_png(&bytes[8..])?;
        Ok(Frame {
            pixels,
            adapter: "ScreenCaptureKit",
            scale,
        })
    })
    .await
    .map_err(|_| NO_FRAME)?
}
