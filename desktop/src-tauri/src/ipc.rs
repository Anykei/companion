use crate::service::{Connection, Service};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tauri::{Manager, State, WebviewWindow, ipc::Channel};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const BROKEN_STREAM: &str = "Связь с локальной службой прервалась.";
const INVALID_STREAM: &str = "Локальная служба вернула некорректный поток.";
const MAX_LINE: usize = 1024 * 1024;
const MAX_IMAGE_URL: usize = 8 * 1024 * 1024 + 24;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Character {
    Nika,
    Rin,
    Mira,
    Yoruichi,
    Blair,
}

impl Character {
    fn id(self) -> &'static str {
        match self {
            Self::Nika => "nika",
            Self::Rin => "rin",
            Self::Mira => "mira",
            Self::Yoruichi => "yoruichi",
            Self::Blair => "blair",
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    User,
    Assistant,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Message {
    role: Role,
    content: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelRoute {
    backend_id: String,
    endpoint: String,
    connection_revision: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChatRequest {
    request_id: String,
    character: Character,
    model: String,
    messages: Vec<Message>,
    images: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    route: Option<ModelRoute>,
    #[serde(default)]
    images_confirmed: bool,
    #[serde(default)]
    compact_reply: bool,
    thread_id: Option<String>,
    related_answer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    scenario: Option<String>,
    #[serde(default)]
    send_as_is: bool,
    #[serde(default)]
    compare_shortcut: bool,
    #[serde(default)]
    discuss_choice: bool,
    #[serde(default)]
    return_to_overlay: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Feedback {
    Warm,
    Less,
    None,
    Like,
    Cooler,
    Undo,
    ResumeTone,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Reaction {
    message_id: String,
    feedback: Feedback,
    thread_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct ChatEvent {
    request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    delta: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    done: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    incomplete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    local: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cooler_left: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    policy: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mood: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    can_reply_to_advice: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    advice_task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    r#match: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_event: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    match_resolution_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    accepted: Option<bool>,
}

impl ChatEvent {
    fn empty(request_id: &str) -> Self {
        Self {
            request_id: request_id.into(),
            delta: None,
            done: None,
            error: None,
            incomplete: None,
            cancelled: None,
            local: None,
            notice: None,
            cooler_left: None,
            policy: None,
            mood: None,
            can_reply_to_advice: None,
            advice_task_id: None,
            r#match: None,
            match_event: None,
            match_resolution_required: None,
            accepted: None,
        }
    }

    fn error(request_id: &str, message: impl Into<String>) -> Self {
        Self {
            error: Some(message.into()),
            ..Self::empty(request_id)
        }
    }

    fn terminal(&self) -> bool {
        self.done == Some(true) || self.cancelled == Some(true) || self.error.is_some()
    }

    fn valid(&self, request_id: &str) -> bool {
        self.request_id == request_id
            && [
                self.delta.is_some(),
                self.done == Some(true),
                self.cancelled == Some(true),
                self.error.is_some(),
                self.accepted == Some(true),
            ]
            .into_iter()
            .filter(|part| *part)
            .count()
                == 1
            && self.done != Some(false)
            && self.cancelled != Some(false)
            && self.accepted != Some(false)
            && self.advice_task_id.as_ref().is_none_or(|id| uuid(id).is_ok())
            && (self.done == Some(true) || (self.local.is_none() && self.notice.is_none()
                && self.cooler_left.is_none() && self.policy.is_none() && self.can_reply_to_advice.is_none()
                && self.advice_task_id.is_none() && self.r#match.is_none() && self.match_event.is_none()
                && self.match_resolution_required.is_none()))
    }
}

#[derive(Default)]
pub struct Streams(Mutex<HashMap<Uuid, CancellationToken>>);

impl Streams {
    pub fn cancel_all(&self) {
        for token in self.0.lock().unwrap().values() {
            token.cancel();
        }
    }

    fn register(&self, id: Uuid) -> Result<ActiveStream<'_>, String> {
        let mut streams = self.0.lock().unwrap();
        if streams.contains_key(&id) || streams.len() >= 8 {
            return Err("Слишком много активных ответов или этот запрос уже выполняется.".into());
        }
        let token = CancellationToken::new();
        streams.insert(id, token.clone());
        Ok(ActiveStream {
            streams: self,
            id,
            token,
        })
    }

    fn cancel(&self, id: Uuid) {
        if let Some(token) = self.0.lock().unwrap().get(&id) {
            token.cancel();
        }
    }
}

struct ActiveStream<'a> {
    streams: &'a Streams,
    id: Uuid,
    token: CancellationToken,
}

impl Drop for ActiveStream<'_> {
    fn drop(&mut self) {
        self.streams.0.lock().unwrap().remove(&self.id);
    }
}

fn uuid(id: &str) -> Result<Uuid, String> {
    let parsed = Uuid::parse_str(id).map_err(|_| "Некорректный идентификатор запроса.")?;
    if parsed.hyphenated().to_string() != id {
        return Err("Некорректный идентификатор запроса.".into());
    }
    Ok(parsed)
}

async fn get(service: &Service, path: &str) -> Result<Value, String> {
    service
        .connection()
        .await?
        .json(Method::GET, path, &[], None)
        .await
}

#[tauri::command]
pub async fn get_characters(service: State<'_, Service>) -> Result<Value, String> {
    get(&service, "/api/characters").await
}

#[tauri::command]
pub async fn get_profiles(service: State<'_, Service>) -> Result<Value, String> {
    get(&service, "/api/profiles").await
}

#[tauri::command]
pub async fn update_profile(
    service: State<'_, Service>,
    character: Character,
    changes: Value,
) -> Result<Value, String> {
    service
        .connection()
        .await?
        .json(
            Method::PUT,
            &format!("/api/profiles/{}", character.id()),
            &[],
            Some(&changes),
        )
        .await
}

#[tauri::command]
pub async fn reset_profile(
    service: State<'_, Service>,
    character: Character,
) -> Result<Value, String> {
    service
        .connection()
        .await?
        .json(
            Method::DELETE,
            &format!("/api/profiles/{}", character.id()),
            &[],
            None,
        )
        .await
}

#[tauri::command]
pub async fn react_profile(
    service: State<'_, Service>,
    character: Character,
    reaction: Reaction,
) -> Result<Value, String> {
    uuid(&reaction.message_id)?;
    if let Some(thread) = &reaction.thread_id { uuid(thread)?; }
    service
        .connection()
        .await?
        .json(
            Method::POST,
            &format!("/api/profiles/{}/feedback", character.id()),
            &[],
            Some(&json!(reaction)),
        )
        .await
}

#[tauri::command]
pub async fn get_persona(service: State<'_, Service>, character: Character) -> Result<Value, String> {
    get(&service, &format!("/api/personas/{}", character.id())).await
}

fn check_persona_size(raw: &str) -> Result<(), String> {
    if raw.len() > 16_384 {
        return Err("Профиль характера ограничен 16 КиБ.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn save_persona(service: State<'_, Service>, character: Character, revision: u64, raw: String) -> Result<Value, String> {
    check_persona_size(&raw)?;
    service.connection().await?.raw_json(Method::PUT, &format!("/api/personas/{}", character.id()),
        &[("revision", &revision.to_string())], raw).await
}

#[tauri::command]
pub async fn reset_persona(service: State<'_, Service>, character: Character, revision: u64) -> Result<Value, String> {
    service.connection().await?.json(Method::DELETE, &format!("/api/personas/{}", character.id()),
        &[("revision", &revision.to_string())], None).await
}

#[tauri::command]
pub async fn preview_persona(
    service: State<'_, Service>, character: Character, mode: String, raw: String,
    thread_id: Option<String>,
) -> Result<Value, String> {
    check_persona_size(&raw)?;
    let mut query = vec![("mode", mode.as_str())];
    if let Some(thread) = &thread_id {
        uuid(thread)?;
        query.push(("thread_id", thread));
    }
    service.connection().await?.raw_json(Method::POST, &format!("/api/personas/{}/preview", character.id()),
        &query, raw).await
}

#[tauri::command]
pub async fn clear_conversation(service: State<'_, Service>, character: Character, thread_id: String) -> Result<(), String> {
    uuid(&thread_id)?;
    service.connection().await?.request(Method::POST, &format!("/api/profiles/{}/conversation/clear", character.id()),
        &[], Some(&json!({"thread_id": thread_id}))).await?;
    Ok(())
}

#[tauri::command]
pub async fn reset_relationship(service: State<'_, Service>, character: Character) -> Result<Value, String> {
    service.connection().await?.json(Method::POST, &format!("/api/profiles/{}/relationship/reset", character.id()),
        &[], Some(&json!({}))).await
}

#[tauri::command]
pub async fn get_companion_state(service: State<'_, Service>, character: Character) -> Result<Value, String> {
    get(&service, &format!("/api/companions/{}", character.id())).await
}

#[tauri::command]
pub async fn set_companion_preferences(
    service: State<'_, Service>, character: Character, revision: u64, preferences: Value,
) -> Result<Value, String> {
    service.connection().await?.json(Method::PUT, &format!("/api/companions/{}/preferences", character.id()),
        &[], Some(&json!({"revision": revision, "preferences": preferences}))).await
}

#[tauri::command]
pub async fn update_companion_memory(
    service: State<'_, Service>, character: Character, revision: u64, action: String, episode_id: Option<String>,
) -> Result<Value, String> {
    if let Some(id) = &episode_id {
        uuid(id)?;
    }
    service.connection().await?.json(Method::POST, &format!("/api/companions/{}/memory", character.id()),
        &[], Some(&json!({"revision": revision, "action": action, "episode_id": episode_id}))).await
}

#[tauri::command]
pub async fn report_companion_scene(
    service: State<'_, Service>, character: Character, thread_id: String, operation_id: String, outcome: String,
    match_id: Option<String>,
) -> Result<Value, String> {
    uuid(&thread_id)?;
    uuid(&operation_id)?;
    if let Some(id) = &match_id { uuid(id)?; }
    service.connection().await?.json(Method::POST, &format!("/api/companions/{}/scene", character.id()),
        &[], Some(&json!({"thread_id": thread_id, "operation_id": operation_id, "outcome": outcome, "match_id": match_id}))).await
}

#[tauri::command]
pub async fn report_game_session(
    window: WebviewWindow, service: State<'_, Service>, thread_id: String,
    revision: u64, candidate_id: String, match_id: String,
) -> Result<Option<Value>, String> {
    if window.label() != "main" {
        return Err("Исход игрового сеанса доступен только в панели.".into());
    }
    let thread_id = uuid(&thread_id)?;
    let match_id = uuid(&match_id)?;
    uuid(&candidate_id)?;
    let connection = service.connection().await?;
    let app = window.app_handle();
    let Some(claim) = crate::desktop::game_session::claim(app, revision, &candidate_id, match_id) else {
        return Ok(None);
    };
    let state: Value = connection.json(Method::POST, "/api/companions/yoruichi/scene", &[], Some(&json!({
        "thread_id": thread_id, "operation_id": claim.operation_id,
        "outcome": claim.outcome, "match_id": match_id, "source": "window",
    }))).await?;
    let remaining_ms = crate::desktop::game_session::remaining_ms(app, revision, &candidate_id, match_id);
    Ok(Some(json!({ "state": state, "remaining_ms": remaining_ms })))
}

#[tauri::command]
pub async fn game_match_context(window: WebviewWindow, service: State<'_, Service>) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("Игровой контекст доступен только в панели.".into());
    }
    get(&service, "/api/companions/yoruichi/game-context").await
}

#[tauri::command]
pub async fn report_auto_game(
    window: WebviewWindow, service: State<'_, Service>, thread_id: String,
    revision: u64, candidate_id: String,
) -> Result<Option<Value>, String> {
    if window.label() != "main" {
        return Err("Исход игрового сеанса доступен только в панели.".into());
    }
    let thread_id = uuid(&thread_id)?;
    uuid(&candidate_id)?;
    let connection = service.connection().await?;
    let app = window.app_handle();
    let Some(claim) = crate::desktop::game_session::auto::claim_auto(app, revision, &candidate_id) else {
        return Ok(None);
    };
    let mut payload = json!({
        "thread_id": thread_id, "operation_id": claim.operation_id,
        "match_id": claim.match_id, "game_id": claim.game_id, "expected_epoch": claim.epoch,
    });
    let path = match (claim.kind, claim.outcome) {
        ("start", None) => {
            payload["action"] = json!("auto_next");
            "/api/companions/yoruichi/match"
        }
        ("result", Some(outcome)) if claim.match_id.is_some() => {
            payload["source"] = json!("auto_window");
            payload["outcome"] = json!(outcome);
            "/api/companions/yoruichi/scene"
        }
        _ => return Ok(None),
    };
    let state: Value = connection.json(Method::POST, path, &[], Some(&payload)).await?;
    let remaining_ms = crate::desktop::game_session::auto::remaining_auto_ms(app, revision, &candidate_id);
    Ok(Some(json!({ "state": state, "remaining_ms": remaining_ms })))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MatchAction { Current, Next }

#[tauri::command]
pub async fn companion_match(
    service: State<'_, Service>, character: Character, thread_id: String, action: MatchAction, operation_id: Option<String>,
    expected_match_id: Option<String>, check_previous: Option<bool>,
) -> Result<Value, String> {
    uuid(&thread_id)?;
    if let Some(id) = &operation_id { uuid(id)?; }
    if let Some(id) = &expected_match_id { uuid(id)?; }
    service.connection().await?.json(Method::POST, &format!("/api/companions/{}/match", character.id()),
        &[], Some(&json!({"thread_id": thread_id, "operation_id": operation_id, "action": action,
            "match_id": expected_match_id, "check_previous": check_previous.unwrap_or(false)}))).await
}

#[tauri::command]
pub async fn preview_companion(
    service: State<'_, Service>, character: Character, options: Value,
) -> Result<Value, String> {
    service.connection().await?.json(Method::POST, &format!("/api/companions/{}/preview", character.id()),
        &[], Some(&options)).await
}

#[tauri::command]
pub async fn get_models(service: State<'_, Service>) -> Result<Value, String> {
    get(&service, "/api/models").await
}

#[tauri::command]
pub async fn get_model_capability(
    service: State<'_, Service>,
    model: String,
    route: Option<ModelRoute>,
) -> Result<Value, String> {
    let encoded = route.map(|value| serde_json::to_string(&value))
        .transpose().map_err(|_| "Некорректный адресат.".to_string())?;
    let mut query = vec![("model", model.as_str())];
    if let Some(value) = &encoded {
        query.push(("route", value));
    }
    service
        .connection()
        .await?
        .json(
            Method::GET,
            "/api/model-capabilities",
            &query,
            None,
        )
        .await
}

#[tauri::command]
pub async fn verify_model_capability(
    service: State<'_, Service>,
    model: String,
    route: Option<ModelRoute>,
) -> Result<Value, String> {
    service
        .connection()
        .await?
        .json(
            Method::POST,
            "/api/model-capabilities/verify",
            &[],
            Some(&json!({"model": model, "route": route})),
        )
        .await
}

#[tauri::command]
pub async fn get_settings(service: State<'_, Service>) -> Result<Value, String> {
    get(&service, "/api/settings").await
}

#[tauri::command]
pub async fn update_settings(service: State<'_, Service>, changes: Value) -> Result<Value, String> {
    service
        .connection()
        .await?
        .json(Method::PUT, "/api/settings", &[], Some(&changes))
        .await
}

#[tauri::command]
pub async fn chat_start(
    service: State<'_, Service>,
    streams: State<'_, Streams>,
    request: ChatRequest,
    on_event: Channel<ChatEvent>,
) -> Result<(), String> {
    let id = uuid(&request.request_id)?;
    let active = streams.register(id)?;
    let event = tokio::select! {
        biased;
        _ = active.token.cancelled() => ChatEvent { cancelled: Some(true), ..ChatEvent::empty(&request.request_id) },
        result = forward_chat(&service, &request, &on_event) =>
            result.unwrap_or_else(|error| ChatEvent::error(&request.request_id, error)),
    };
    let _ = on_event.send(event);
    Ok(())
}

async fn forward_chat(
    service: &Service,
    request: &ChatRequest,
    on_event: &Channel<ChatEvent>,
) -> Result<ChatEvent, String> {
    for id in [&request.thread_id, &request.related_answer_id, &request.match_id].into_iter().flatten() {
        uuid(id)?;
    }
    if request.messages.len() > 13
        || request.images.len() > 2
        || request.images.iter().any(|url| url.len() > MAX_IMAGE_URL)
    {
        return Err("Уменьши историю или размер вложений.".into());
    }
    let connection = service.connection().await?;
    let body = serde_json::to_value(request).map_err(|_| "Некорректный запрос.")?;
    let mut response = connection
        .request(Method::POST, "/api/chat", &[], Some(&body))
        .await?;
    let mut decoder = Lines::default();
    while let Some(chunk) = response.chunk().await.map_err(|_| BROKEN_STREAM)? {
        let terminal = decoder.push(&chunk, |line| {
            let event: ChatEvent = serde_json::from_slice(line).map_err(|_| INVALID_STREAM)?;
            if !event.valid(&request.request_id) || (event.accepted == Some(true) && !request.return_to_overlay) {
                return Err(INVALID_STREAM);
            }
            if event.terminal() {
                return Ok(Some(event));
            }
            on_event.send(event).map_err(|_| BROKEN_STREAM)?;
            Ok(None)
        })?;
        if let Some(event) = terminal {
            return Ok(event);
        }
    }
    Err(BROKEN_STREAM.into())
}

#[derive(Default)]
struct Lines(Vec<u8>);

impl Lines {
    fn push<T>(
        &mut self,
        data: &[u8],
        mut consume: impl FnMut(&[u8]) -> Result<Option<T>, &'static str>,
    ) -> Result<Option<T>, &'static str> {
        for part in data.split_inclusive(|byte| *byte == b'\n') {
            if self.0.len() + part.len() > MAX_LINE {
                return Err(INVALID_STREAM);
            }
            self.0.extend_from_slice(part);
            if part.ends_with(b"\n") {
                let result = consume(&self.0)?;
                self.0.clear();
                if result.is_some() {
                    return Ok(result);
                }
            }
        }
        Ok(None)
    }
}

#[tauri::command]
pub async fn chat_cancel(
    service: State<'_, Service>,
    streams: State<'_, Streams>,
    request_id: String,
) -> Result<(), String> {
    let id = uuid(&request_id)?;
    let connection = service.connection().await.ok();
    streams.cancel(id);
    if let Some(connection) = connection {
        cancel_remote(connection, id).await;
    }
    Ok(())
}

async fn cancel_remote(connection: Connection, id: Uuid) {
    let path = format!("/api/chat/{id}");
    let _ = timeout(
        Duration::from_secs(3),
        connection.request(Method::DELETE, &path, &[], None),
    )
    .await;
}

#[tauri::command]
pub async fn service_restart(
    service: State<'_, Service>,
    streams: State<'_, Streams>,
) -> Result<(), String> {
    streams.cancel_all();
    service.restart().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_waits_for_the_rest_of_a_multibyte_character_and_line() {
        let line = "{\"request_id\":\"abc\",\"delta\":\"Мира\"}\n".as_bytes();
        let split = line.iter().position(|byte| !byte.is_ascii()).unwrap() + 1;
        let mut decoder = Lines::default();
        assert!(
            decoder
                .push::<ChatEvent>(&line[..split], |_| panic!("incomplete line"))
                .unwrap()
                .is_none()
        );
        let event = decoder
            .push(&line[split..], |line| {
                Ok(Some(serde_json::from_slice::<ChatEvent>(line).unwrap()))
            })
            .unwrap()
            .unwrap();
        assert_eq!(event.delta.as_deref(), Some("Мира"));
        assert!(event.valid("abc"));
        assert!(!event.valid("old-request"));
    }

    #[test]
    fn decoder_stops_after_first_terminal_and_rejects_an_oversized_line() {
        let mut decoder = Lines::default();
        assert_eq!(
            decoder
                .push(b"done\nlate\n", |line| {
                    assert_eq!(line, b"done\n");
                    Ok(Some(1))
                })
                .unwrap(),
            Some(1)
        );
        assert!(
            decoder
                .push::<()>(&vec![b'x'; MAX_LINE + 1], |_| panic!("oversized line"))
                .is_err()
        );
    }
}
