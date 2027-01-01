use super::{
    CANCELLED, Candidate, CaptureInfo, CaptureKind, FRAME_LIMIT, Frame, NO_FRAME, decode_png,
};
use ashpd::{
    Error as PortalError,
    desktop::{
        ResponseError,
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
    os::fd::{AsRawFd, OwnedFd},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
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

pub fn overlay_support(_: &AppHandle) -> super::OverlaySupport {
    use super::{OverlayCapability, OverlaySupport};
    use gtk::prelude::ObjectExt as _;

    let x11 = gtk::gdk::Display::default()
        .is_some_and(|display| display.type_().name() == "GdkX11Display");
    if wayland() || !x11 {
        return OverlaySupport {
            transparency: OverlayCapability::Unverified,
            topmost: OverlayCapability::Unavailable,
            click_through: OverlayCapability::Unverified,
            selective_input: OverlayCapability::Unavailable,
        };
    }

    let has_alpha = gtk::gdk::Screen::default()
        .is_some_and(|screen| screen.is_composited() && screen.rgba_visual().is_some());
    OverlaySupport {
        transparency: if has_alpha {
            OverlayCapability::Supported
        } else {
            OverlayCapability::Unavailable
        },
        topmost: OverlayCapability::Supported,
        click_through: OverlayCapability::Supported,
        selective_input: if has_alpha {
            OverlayCapability::Supported
        } else {
            OverlayCapability::Unavailable
        },
    }
}

async fn portal_version(interface: &str) -> Option<u32> {
    let connection = Connection::session().await.ok()?;
    let proxy = Proxy::new(&connection, PORTAL_DESTINATION, PORTAL_PATH, interface)
        .await
        .ok()?;
    proxy.get_property("version").await.ok()
}

type Properties = HashMap<String, OwnedValue>;
type PortalOptions<'a> = HashMap<&'a str, Value<'a>>;

pub async fn capture_info() -> CaptureInfo {
    let probe = async {
        let version = portal_version("org.freedesktop.portal.ScreenCast").await?;
        let plugins = tokio::task::spawn_blocking(|| {
            gst::init().is_ok()
                && ["pipewiresrc", "videoconvert", "pngenc", "appsink"]
                    .iter()
                    .all(|name| gst::ElementFactory::find(name).is_some())
        })
        .await
        .unwrap_or(false);
        if !plugins {
            return None;
        }
        let portal = Screencast::new().await.ok()?;
        let available = portal.available_source_types().await.ok()?;
        let window = available.contains(SourceType::Window);
        let display = available.contains(SourceType::Monitor);
        (window || display).then_some((version, window, display))
    };
    match timeout(Duration::from_secs(3), probe).await {
        Ok(Some((version, window, display))) => CaptureInfo {
            window,
            display,
            requires_source: false,
            detail: format!("ScreenCast v{version} · один кадр PipeWire"),
        },
        _ => CaptureInfo {
            window: false,
            display: false,
            requires_source: false,
            detail: "Захват ScreenCast/PipeWire недоступен. Можно импортировать файл или вставить изображение.".into(),
        },
    }
}

fn portal_error(error: PortalError) -> String {
    match error {
        PortalError::Response(ResponseError::Cancelled) => CANCELLED.into(),
        _ => "Портал отклонил запрос или источник стал недоступен. Можно импортировать файл или вставить изображение.".into(),
    }
}

pub async fn capture_once(
    kind: CaptureKind,
    _: Option<Candidate>,
    token: CancellationToken,
) -> Result<Frame, String> {
    let source = match kind {
        CaptureKind::Window => SourceType::Window,
        CaptureKind::Display => SourceType::Monitor,
    };
    let information = Screencast::new().await.map_err(portal_error)?;
    if !information
        .available_source_types()
        .await
        .map_err(portal_error)?
        .contains(source)
    {
        return Err("Портал не поддерживает выбранный тип источника.".into());
    }
    let cursor = match information.available_cursor_modes().await {
        Ok(modes) if modes.contains(CursorMode::Hidden) => Some(CursorMode::Hidden),
        Ok(modes) if modes.contains(CursorMode::Metadata) => Some(CursorMode::Metadata),
        Ok(_) => return Err("Портал не позволяет снять кадр без курсора.".into()),
        // ScreenCast v1 has no cursor-mode property. Its default mode hides the cursor.
        Err(_) => None,
    };
    let connection = Connection::session().await.map_err(|_| NO_FRAME)?;
    let portal = Proxy::new(
        &connection,
        PORTAL_DESTINATION,
        PORTAL_PATH,
        "org.freedesktop.portal.ScreenCast",
    )
    .await
    .map_err(|_| NO_FRAME)?;
    let session_token = format!("companion_{}", uuid::Uuid::new_v4().simple());
    let mut created = portal_request(
        &connection,
        &portal,
        "CreateSession",
        None,
        HashMap::from([("session_handle_token", Value::from(session_token.as_str()))]),
        &token,
        Duration::from_secs(4),
    )
    .await?;
    let handle = created.remove("session_handle").ok_or(NO_FRAME)?;
    let session_path = if let Ok(path) = <&str>::try_from(&handle) {
        OwnedObjectPath::try_from(path).map_err(|_| NO_FRAME)?
    } else {
        OwnedObjectPath::try_from(handle).map_err(|_| NO_FRAME)?
    };
    let session = Proxy::new(
        &connection,
        PORTAL_DESTINATION,
        &session_path,
        "org.freedesktop.portal.Session",
    )
    .await
    .map_err(|_| NO_FRAME)?;
    let result = async {
        let mut closed = session.receive_signal("Closed").await.map_err(|_| NO_FRAME)?;
        let mut options = HashMap::from([
            ("types", Value::from(source as u32)),
            ("multiple", Value::Bool(false)),
            ("persist_mode", Value::from(0u32)),
        ]);
        if let Some(cursor) = cursor {
            options.insert("cursor_mode", Value::from(cursor as u32));
        }
        portal_request(&connection, &portal, "SelectSources", Some((&session_path, false)),
            options, &token, Duration::from_secs(8)).await?;
        let mut selected = portal_request(&connection, &portal, "Start", Some((&session_path, true)),
            HashMap::new(), &token, CHOICE_TIMEOUT).await?;
        let mut streams = Vec::<(u32, Properties)>::try_from(
            selected.remove("streams").ok_or(NO_FRAME)?
        ).map_err(|_| NO_FRAME)?;
        if streams.len() != 1 {
            return Err(NO_FRAME.into());
        }
        let (node, mut props) = streams.pop().unwrap();
        if let Some(kind) = props.remove("source_type") {
            if u32::try_from(kind).ok() != Some(source as u32) {
                return Err("Портал вернул источник другого типа.".into());
            }
        }
        let size = props.remove("size").and_then(|value| {
            let pair = ashpd::zbus::zvariant::Structure::try_from(value).ok()?;
            <(i32, i32)>::try_from(pair).ok()
        });
        let options: PortalOptions<'_> = HashMap::new();
        let parameters = (&session_path, options);
        let fd: ashpd::zbus::zvariant::OwnedFd = tokio::select! {
            _ = token.cancelled() => return Err(CANCELLED.into()),
            _ = closed.next() => return Err(NO_FRAME.into()),
            result = timeout(Duration::from_secs(4), portal.call("OpenPipeWireRemote", &parameters)) =>
                result.map_err(|_| NO_FRAME)?.map_err(|_| NO_FRAME)?,
        };
        let worker_token = token.child_token();
        let abort = worker_token.clone();
        let mut worker = tokio::task::spawn_blocking(move || pipewire_frame(fd.into(), node, &worker_token));
        let pixels = tokio::select! {
            _ = closed.next() => {
                abort.cancel();
                let _ = worker.await;
                return Err("Портал закрыл источник во время захвата.".into());
            }
            result = &mut worker => result.map_err(|_| NO_FRAME)??,
        };
        let scale = size.and_then(|(w,h)| {
            if w <= 0 || h <= 0 {
                return None;
            }
            let x = f64::from(pixels.width()) / f64::from(w);
            let y = f64::from(pixels.height()) / f64::from(h);
            ((x - y).abs() < 0.02).then_some((x + y) / 2.0)
        });
        Ok(Frame { pixels, adapter: "XDG ScreenCast / PipeWire", scale })
    }.await;
    let _ = timeout(
        Duration::from_secs(3),
        session.call::<_, _, ()>("Close", &()),
    )
    .await;
    result
}

async fn portal_request<'a>(
    connection: &Connection,
    portal: &Proxy<'_>,
    method: &str,
    session: Option<(&OwnedObjectPath, bool)>,
    mut options: PortalOptions<'a>,
    cancellation: &CancellationToken,
    duration: Duration,
) -> Result<Properties, String> {
    let sender = connection
        .unique_name()
        .ok_or(NO_FRAME)?
        .as_str()
        .trim_start_matches(':')
        .replace('.', "_");
    let token = format!("companion_{}", uuid::Uuid::new_v4().simple());
    let path = format!("{PORTAL_PATH}/request/{sender}/{token}");
    let request = Proxy::new(
        connection,
        PORTAL_DESTINATION,
        path.as_str(),
        "org.freedesktop.portal.Request",
    )
    .await
    .map_err(|_| NO_FRAME)?;
    let mut responses = request
        .receive_signal("Response")
        .await
        .map_err(|_| NO_FRAME)?;
    let mut options: PortalOptions<'_> = options.drain().collect();
    options.insert("handle_token", Value::from(token.as_str()));
    let wait = async {
        let actual: OwnedObjectPath = match session {
            Some((path, true)) => portal.call(method, &(path, "", options)).await,
            Some((path, false)) => portal.call(method, &(path, options)).await,
            None => portal.call(method, &options).await,
        }
        .map_err(|_| NO_FRAME)?;
        if actual.as_str() != path {
            if let Ok(actual) = Proxy::new(
                connection,
                PORTAL_DESTINATION,
                actual,
                "org.freedesktop.portal.Request",
            )
            .await
            {
                let _ = timeout(
                    Duration::from_secs(2),
                    actual.call::<_, _, ()>("Close", &()),
                )
                .await;
            }
            return Err(NO_FRAME);
        }
        let message = responses.next().await.ok_or(NO_FRAME)?;
        let (code, response): (u32, Properties) =
            message.body().deserialize().map_err(|_| NO_FRAME)?;
        match code {
            0 => Ok(response),
            1 => Err(CANCELLED),
            _ => Err("Доступ к выбранному источнику отклонён или он стал недоступен."),
        }
    };
    let error = tokio::select! {
        _ = cancellation.cancelled() => CANCELLED,
        outcome = timeout(duration, wait) => match outcome {
            Ok(result) => return result.map_err(str::to_owned),
            Err(_) => "Истекло время захвата.",
        },
    };
    let _ = timeout(
        Duration::from_secs(2),
        request.call::<_, _, ()>("Close", &()),
    )
    .await;
    Err(error.into())
}

fn pipewire_frame(
    fd: OwnedFd,
    node: u32,
    token: &CancellationToken,
) -> Result<image::RgbaImage, String> {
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
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if token.is_cancelled() {
                return Err(CANCELLED.into());
            }
            if let Some(sample) = sink.try_pull_sample(gst::ClockTime::from_mseconds(100)) {
                let map = sample
                    .buffer()
                    .ok_or(NO_FRAME)?
                    .map_readable()
                    .map_err(|_| NO_FRAME)?;
                if map.size() > FRAME_LIMIT {
                    return Err(NO_FRAME.into());
                }
                return decode_png(map.as_slice());
            }
            if sink.is_eos() {
                break;
            }
        }
        Err("Источник не передал свежий кадр.".into())
    })();
    let _ = pipeline.set_state(gst::State::Null);
    drop(pipeline);
    drop(fd);
    result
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
