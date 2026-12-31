use super::{CANCELLED, CaptureInfo, FRAME_LIMIT, Frame, NO_FRAME};
use crate::service::bundled_binary;
use std::{process::Stdio, time::Duration};
use tauri::AppHandle;
use tokio::{io::AsyncReadExt as _, process::Command, time::timeout};

pub fn wayland() -> bool {
    false
}
pub fn session_description() -> String {
    "AppKit · WKWebView".into()
}
pub fn click_through_possible(_: &AppHandle) -> bool {
    true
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
        available,
        may_save_file: false,
        detail: if available {
            "ScreenCaptureKit · окно или дисплей"
        } else {
            "ScreenCaptureKit недоступен. Можно импортировать файл или вставить изображение."
        }
        .into(),
    }
}

pub async fn capture_once(_: &AppHandle, _: CaptureInfo) -> Result<Frame, String> {
    let path = bundled_binary("companion-capture")?;
    let mut child = Command::new(path)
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
        .take(FRAME_LIMIT as u64 + 1);
    let result = timeout(Duration::from_secs(83), async {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await.map_err(|_| NO_FRAME)?;
        if bytes.len() > FRAME_LIMIT { return Err(NO_FRAME); }
        let status = child.wait().await.map_err(|_| NO_FRAME)?;
        match status.code() {
            Some(0) if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => Ok(Frame { bytes, format: "png" }),
            Some(2) => Err(CANCELLED),
            Some(3) => Err("Доступ к записи экрана отклонён. Открой настройки конфиденциальности macOS или импортируй файл."),
            Some(4) => Err("Истекло время захвата."),
            _ => Err(NO_FRAME),
        }
    }).await;
    if !matches!(result, Ok(Ok(_))) {
        let _ = child.kill().await;
    }
    result
        .map_err(|_| "Истекло время захвата.")?
        .map_err(str::to_owned)
}
