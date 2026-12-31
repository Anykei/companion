use super::{CANCELLED, CaptureInfo, FRAME_LIMIT, Frame, NO_FRAME};
use ashpd::{
    Error as PortalError,
    desktop::{
        PersistMode, ResponseError,
        global_shortcuts::{GlobalShortcuts, NewShortcut},
        screencast::{CursorMode, Screencast, SourceType},
    },
    zbus::{
        Connection, Proxy,
        zvariant::{OwnedObjectPath, OwnedValue, Value},
    },
};
use futures_util::StreamExt as _;
use gst::prelude::*;
use gstreamer as gst;
use std::{
    collections::HashMap,
    io::Read,
    os::fd::{AsRawFd, OwnedFd},
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::AppHandle;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const PORTAL_DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const CHOICE_TIMEOUT: Duration = Duration::from_secs(75);
const SHORTCUT_ID: &str = "companion-panel";

pub fn wayland() -> bool {
    std::env::var("XDG_SESSION_TYPE").is_ok_and(|session| session.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty())
}

pub fn session_description() -> String {
    if wayland() {
        "Wayland · WebKitGTK".into()
    } else {
        "X11 · WebKitGTK".into()
    }
}

pub fn click_through_possible(_: &AppHandle) -> bool {
    use gtk::prelude::ObjectExt as _;
    !wayland()
        && gtk::gdk::Display::default()
            .is_some_and(|display| display.type_().name() == "GdkX11Display")
        && gtk::gdk::Screen::default().is_some_and(|screen| screen.is_composited())
}

async fn portal_version(interface: &str) -> Option<u32> {
    let connection = Connection::session().await.ok()?;
    let proxy = Proxy::new(&connection, PORTAL_DESTINATION, PORTAL_PATH, interface)
        .await
        .ok()?;
    proxy.get_property("version").await.ok()
}

pub async fn capture_info() -> CaptureInfo {
    let probe = async {
        let (cast, screenshot) = tokio::join!(
            portal_version("org.freedesktop.portal.ScreenCast"),
            portal_version("org.freedesktop.portal.Screenshot"),
        );
        if let Some(version) = cast {
            let plugins = tokio::task::spawn_blocking(|| {
                gst::init().is_ok()
                    && ["pipewiresrc", "videoconvert", "pngenc", "appsink"]
                        .iter()
                        .all(|name| gst::ElementFactory::find(name).is_some())
            })
            .await
            .unwrap_or(false);
            if plugins {
                if let Ok(proxy) = Screencast::new().await {
                    if let Ok(types) = proxy.available_source_types().await {
                        if types.contains(SourceType::Window) || types.contains(SourceType::Monitor)
                        {
                            return CaptureInfo {
                                available: true,
                                may_save_file: false,
                                detail: format!("ScreenCast v{version} · один кадр PipeWire"),
                            };
                        }
                    }
                }
            }
        }
        if let Some(version) = screenshot.filter(|version| *version >= 2) {
            return CaptureInfo {
                available: true,
                may_save_file: true,
                detail: format!("Screenshot v{version} · портал может сохранить файл снимка"),
            };
        }
        CaptureInfo {
            available: false,
            may_save_file: false,
            detail: format!(
                "Нет подходящего портала захвата (ScreenCast: {:?}, Screenshot: {:?}). Можно импортировать файл или вставить изображение.",
                cast, screenshot
            ),
        }
    };
    timeout(Duration::from_secs(3), probe).await.unwrap_or_else(|_| CaptureInfo {
        available: false, may_save_file: false, detail: "Портал рабочего стола не ответил. Можно импортировать файл или вставить изображение.".into(),
    })
}

pub async fn capture_once(_: &AppHandle, info: CaptureInfo) -> Result<Frame, String> {
    if info.may_save_file {
        screenshot().await
    } else {
        screencast().await
    }
}

fn portal_error(error: PortalError) -> String {
    match error {
        PortalError::Response(ResponseError::Cancelled) => CANCELLED.into(),
        _ => "Портал отклонил запрос или источник стал недоступен. Можно импортировать файл или вставить изображение.".into(),
    }
}

async fn screenshot() -> Result<Frame, String> {
    let path = request_screenshot()
        .await?
        .to_file_path()
        .map_err(|_| "Портал не вернул локальный файл снимка.")?;
    tokio::task::spawn_blocking(move || {
        let file = std::fs::File::open(path).map_err(|_| NO_FRAME)?;
        let mut bytes = Vec::new();
        file.take(FRAME_LIMIT as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| NO_FRAME)?;
        png_frame(bytes)
    })
    .await
    .map_err(|_| NO_FRAME)?
}

async fn request_screenshot() -> Result<url::Url, String> {
    let connection = Connection::session().await.map_err(|_| NO_FRAME)?;
    let sender = connection
        .unique_name()
        .ok_or(NO_FRAME)?
        .as_str()
        .trim_start_matches(':')
        .replace('.', "_");
    let token = format!("companion_{}", uuid::Uuid::new_v4().simple());
    let path = format!("{PORTAL_PATH}/request/{sender}/{token}");
    let portal = Proxy::new(
        &connection,
        PORTAL_DESTINATION,
        PORTAL_PATH,
        "org.freedesktop.portal.Screenshot",
    )
    .await
    .map_err(|_| NO_FRAME)?;
    let pending = Proxy::new(
        &connection,
        PORTAL_DESTINATION,
        path.as_str(),
        "org.freedesktop.portal.Request",
    )
    .await
    .map_err(|_| NO_FRAME)?;
    let mut responses = pending
        .receive_signal("Response")
        .await
        .map_err(|_| NO_FRAME)?;
    let options = HashMap::from([
        ("interactive", Value::from(true)),
        ("handle_token", Value::from(token.as_str())),
    ]);
    let wait = async {
        let actual: OwnedObjectPath = portal
            .call("Screenshot", &("", options))
            .await
            .map_err(|_| NO_FRAME)?;
        if actual.as_str() != path {
            if let Ok(request) = Proxy::new(
                &connection,
                PORTAL_DESTINATION,
                actual.as_str(),
                "org.freedesktop.portal.Request",
            )
            .await
            {
                let _ = timeout(
                    Duration::from_secs(2),
                    request.call::<_, _, ()>("Close", &()),
                )
                .await;
            }
            return Err(NO_FRAME);
        }
        let response = responses.next().await.ok_or(NO_FRAME)?;
        let (code, mut result): (u32, HashMap<String, OwnedValue>) =
            response.body().deserialize().map_err(|_| NO_FRAME)?;
        if code == 1 {
            return Err(CANCELLED);
        }
        if code != 0 {
            return Err(NO_FRAME);
        }
        let uri = String::try_from(result.remove("uri").ok_or(NO_FRAME)?).map_err(|_| NO_FRAME)?;
        url::Url::parse(&uri).map_err(|_| NO_FRAME)
    };
    match timeout(CHOICE_TIMEOUT, wait).await {
        Ok(result) => result.map_err(str::to_owned),
        Err(_) => {
            let _ = timeout(
                Duration::from_secs(2),
                pending.call::<_, _, ()>("Close", &()),
            )
            .await;
            Err("Истекло время захвата.".into())
        }
    }
}

async fn screencast() -> Result<Frame, String> {
    let portal = Screencast::new().await.map_err(portal_error)?;
    let session = timeout(Duration::from_secs(3), portal.create_session())
        .await
        .map_err(|_| "Портал не открыл сеанс захвата.")?
        .map_err(portal_error)?;
    let capture = async {
        let types = portal
            .available_source_types()
            .await
            .map_err(portal_error)?
            & (SourceType::Monitor | SourceType::Window);
        if types.is_empty() {
            return Err(NO_FRAME.into());
        }
        let modes = portal.available_cursor_modes().await.ok();
        let cursor = if modes.is_some_and(|modes| modes.contains(CursorMode::Hidden)) {
            CursorMode::Hidden
        } else {
            CursorMode::Embedded
        };
        portal
            .select_sources(&session, cursor, types, false, None, PersistMode::DoNot)
            .await
            .map_err(portal_error)?
            .response()
            .map_err(portal_error)?;
        let selection = portal
            .start(&session, None)
            .await
            .map_err(portal_error)?
            .response()
            .map_err(portal_error)?;
        let [stream] = selection.streams() else {
            return Err(NO_FRAME.into());
        };
        let fd = portal
            .open_pipe_wire_remote(&session)
            .await
            .map_err(portal_error)?;
        let node = stream.pipe_wire_node_id();
        tokio::task::spawn_blocking(move || pipewire_frame(fd, node))
            .await
            .map_err(|_| NO_FRAME)?
    };
    let result = timeout(CHOICE_TIMEOUT + Duration::from_secs(7), capture).await;
    let _ = timeout(Duration::from_secs(3), session.close()).await;
    result.map_err(|_| "Истекло время захвата.".to_owned())?
}

fn pipewire_frame(fd: OwnedFd, node: u32) -> Result<Frame, String> {
    let input = format!(
        "pipewiresrc fd={} path={node} num-buffers=1 ! videoconvert ! pngenc snapshot=true ! appsink name=frame sync=false max-buffers=1",
        fd.as_raw_fd()
    );
    let pipeline = gst::parse::launch(&input)
        .map_err(|_| NO_FRAME)?
        .downcast::<gst::Pipeline>()
        .map_err(|_| NO_FRAME)?;
    let sink = pipeline
        .by_name("frame")
        .ok_or(NO_FRAME)?
        .downcast::<gstreamer_app::AppSink>()
        .map_err(|_| NO_FRAME)?;
    let result = (|| {
        pipeline
            .set_state(gst::State::Playing)
            .map_err(|_| NO_FRAME)?;
        let sample = sink
            .try_pull_sample(gst::ClockTime::from_seconds(5))
            .ok_or(NO_FRAME)?;
        let map = sample
            .buffer()
            .ok_or(NO_FRAME)?
            .map_readable()
            .map_err(|_| NO_FRAME)?;
        if map.size() > FRAME_LIMIT {
            return Err(NO_FRAME);
        }
        Ok(map.as_slice().to_vec())
    })();
    let _ = pipeline.set_state(gst::State::Null);
    drop(pipeline);
    drop(fd);
    png_frame(result?)
}

fn png_frame(bytes: Vec<u8>) -> Result<Frame, String> {
    if bytes.is_empty() || bytes.len() > FRAME_LIMIT {
        return Err(NO_FRAME.into());
    }
    let mut image =
        image::ImageReader::with_format(std::io::Cursor::new(&bytes), image::ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(160_000_000);
    image.limits(limits);
    let decoded = image.decode().map_err(|_| NO_FRAME)?;
    if !decoded.to_rgb8().pixels().any(|pixel| pixel.0 != [0, 0, 0]) {
        return Err(NO_FRAME.into());
    }
    Ok(Frame {
        bytes,
        format: "png",
    })
}

pub struct PortalShortcut {
    cancellation: CancellationToken,
    assignment: Arc<Mutex<Option<String>>>,
}

impl PortalShortcut {
    pub fn assignment(&self) -> Option<String> {
        self.assignment.lock().unwrap().clone()
    }
}

impl Drop for PortalShortcut {
    fn drop(&mut self) {
        self.cancellation.cancel();
    }
}

fn portal_trigger(shortcut: &str) -> String {
    let mut keys: Vec<_> = shortcut.split('+').map(str::trim).collect();
    let Some(key) = keys.pop() else {
        return String::new();
    };
    let mut parts: Vec<_> = keys
        .into_iter()
        .map(|modifier| match modifier.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => "CTRL".to_owned(),
            "cmd" | "command" | "super" | "meta" => "LOGO".to_owned(),
            "alt" | "option" => "ALT".to_owned(),
            "shift" => "SHIFT".to_owned(),
            other => other.to_ascii_uppercase(),
        })
        .collect();
    parts.push(match key.to_ascii_lowercase().as_str() {
        "space" => "space".into(),
        "enter" | "return" => "Return".into(),
        "escape" | "esc" => "Escape".into(),
        "arrowup" => "Up".into(),
        "arrowdown" => "Down".into(),
        "arrowleft" => "Left".into(),
        "arrowright" => "Right".into(),
        _ if key.len() == 1 => key.to_ascii_lowercase(),
        _ => key.to_owned(),
    });
    parts.join("+")
}

#[cfg(test)]
#[test]
fn shortcut_formats_portal_modifiers_and_keys() {
    assert_eq!(portal_trigger("Ctrl+Shift+Space"), "CTRL+SHIFT+space");
    assert_eq!(portal_trigger("Super+Alt+ArrowDown"), "LOGO+ALT+Down");
}

pub async fn bind_portal_shortcut(
    shortcut: Option<String>,
    prompt: bool,
    activated: impl Fn() + Send + Sync + 'static,
) -> Result<Option<(PortalShortcut, String)>, String> {
    let Some(shortcut) = shortcut else {
        return Ok(None);
    };
    let version = timeout(
        Duration::from_secs(3),
        portal_version("org.freedesktop.portal.GlobalShortcuts"),
    )
    .await
    .ok()
    .flatten()
    .ok_or("Портал GlobalShortcuts недоступен. Используй главное окно или меню.")?;
    if !prompt {
        return Err(format!(
            "GlobalShortcuts v{version} доступен. Для назначения нажми кнопку в настройках."
        ));
    }
    let portal: GlobalShortcuts<'static> = GlobalShortcuts::new().await.map_err(portal_error)?;
    let session = timeout(Duration::from_secs(3), portal.create_session())
        .await
        .map_err(|_| "Портал не открыл сеанс сочетаний.")?
        .map_err(portal_error)?;
    let binding = async {
        let trigger = portal_trigger(&shortcut);
        let shortcuts = [
            NewShortcut::new(SHORTCUT_ID, "Companion Lab: открыть панель")
                .preferred_trigger(trigger.as_str()),
        ];
        let reply = portal
            .bind_shortcuts(&session, &shortcuts, None)
            .await
            .map_err(portal_error)?
            .response()
            .map_err(portal_error)?;
        let label = reply
            .shortcuts()
            .iter()
            .find(|item| item.id() == SHORTCUT_ID)
            .map(|item| item.trigger_description().to_owned())
            .filter(|text| !text.is_empty())
            .ok_or("Портал не назначил сочетание. Возможно, клавиши заняты.")?;
        let path = serde_json::to_value(&session)
            .ok()
            .and_then(|value| value.as_str().map(str::to_owned))
            .ok_or("Портал вернул некорректный сеанс.")?;
        Ok::<_, String>((label, path))
    };
    let result = timeout(CHOICE_TIMEOUT, binding).await;
    let (label, path) = match result {
        Ok(Ok(value)) => value,
        other => {
            let _ = timeout(Duration::from_secs(3), session.close()).await;
            return Err(other.err().map_or_else(
                || "Сочетание отклонено или занято. Используй главное окно или меню.".to_owned(),
                |_| "Истекло время назначения клавиш.".to_owned(),
            ));
        }
    };
    let token = CancellationToken::new();
    let cancellation = token.clone();
    let assignment = Arc::new(Mutex::new(Some(label.clone())));
    let updated = Arc::clone(&assignment);
    tauri::async_runtime::spawn(async move {
        if let (Ok(events), Ok(closed), Ok(changes)) = (
            portal.receive_activated().await,
            session.receive_closed().await,
            portal.receive_shortcuts_changed().await,
        ) {
            futures_util::pin_mut!(events, closed, changes);
            loop {
                tokio::select! {
                    _ = cancellation.cancelled() => break,
                    _ = closed.next() => break,
                    event = events.next() => match event {
                        Some(event) if event.session_handle().as_str() == path && event.shortcut_id() == SHORTCUT_ID => activated(),
                        Some(_) => (),
                        None => break,
                    },
                    change = changes.next() => match change {
                        Some(change) if change.session_handle().as_str() == path => {
                            *updated.lock().unwrap() = change.shortcuts().iter()
                                .find(|shortcut| shortcut.id() == SHORTCUT_ID)
                                .map(|shortcut| shortcut.trigger_description().to_owned())
                                .filter(|text| !text.is_empty());
                        }
                        Some(_) => (),
                        None => break,
                    },
                }
            }
        }
        updated.lock().unwrap().take();
        let _ = timeout(Duration::from_secs(3), session.close()).await;
    });
    Ok(Some((
        PortalShortcut {
            cancellation: token,
            assignment,
        },
        label,
    )))
}
