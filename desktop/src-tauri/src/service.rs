use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method, RequestBuilder, Response, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, Command},
    sync::{Mutex, RwLock},
    time::timeout,
};

const START_ERROR: &str = "Локальная служба не ответила. Перезапусти её.";
const DISCONNECTED: &str = "Нет связи с локальной службой. Перезапусти её.";

#[derive(Clone)]
pub struct Connection {
    port: u16,
    token: String,
    client: Client,
}

impl Connection {
    pub async fn request(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Response, String> {
        let url = format!("http://127.0.0.1:{}{path}", self.port);
        let mut request = self
            .client
            .request(method, url)
            .bearer_auth(&self.token)
            .query(query);
        if let Some(fields) = body {
            request = request.json(fields);
        }
        self.send(request).await
    }

    async fn send(&self, request: RequestBuilder) -> Result<Response, String> {
        let mut response = request.send().await.map_err(|_| DISCONNECTED.to_owned())?;
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status();
        let fallback = format!("Локальная служба вернула HTTP {status}.");
        if let Ok(Ok(Some(chunk))) = timeout(Duration::from_secs(2), response.chunk()).await {
            if chunk.len() <= 16_384 {
                if let Ok(body) = serde_json::from_slice::<Value>(&chunk) {
                    if let Some(detail) = body.get("detail").and_then(Value::as_str) {
                        return Err(detail.to_owned());
                    }
                }
            }
        }
        Err(fallback)
    }

    pub async fn json(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value, String> {
        timeout(Duration::from_secs(55), async {
            self.request(method, path, query, body)
                .await?
                .json()
                .await
                .map_err(|_| "Локальная служба вернула некорректный ответ.".to_owned())
        })
        .await
        .map_err(|_| "Истекло время ожидания локальной службы.".to_owned())?
    }

    pub async fn raw_json(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        raw: String,
    ) -> Result<Value, String> {
        let url = format!("http://127.0.0.1:{}{path}", self.port);
        let request = self.client.request(method, url).bearer_auth(&self.token).query(query)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(raw);
        timeout(Duration::from_secs(55), async {
            self.send(request).await?.json().await
                .map_err(|_| "Локальная служба вернула некорректный ответ.".to_owned())
        }).await.map_err(|_| "Истекло время ожидания локальной службы.".to_owned())?
    }
}

pub struct Service {
    process: Mutex<Option<Process>>,
    status: RwLock<Result<Connection, String>>,
}

impl Default for Service {
    fn default() -> Self {
        Self {
            process: Mutex::new(None),
            status: RwLock::new(Err("Запускается локальная служба…".into())),
        }
    }
}

impl Service {
    pub async fn restart(&self) -> Result<(), String> {
        let mut child = self.process.lock().await;
        *self.status.write().await = Err("Запускается локальная служба…".into());
        if let Some(process) = child.take() {
            process.stop().await;
        }
        match Process::launch().await {
            Ok(process) => {
                *self.status.write().await = Ok(process.connection.clone());
                *child = Some(process);
                Ok(())
            }
            Err(error) => {
                *self.status.write().await = Err(error.clone());
                Err(error)
            }
        }
    }

    pub async fn stop(&self) {
        let mut child = self.process.lock().await;
        *self.status.write().await = Err(DISCONNECTED.into());
        if let Some(process) = child.take() {
            process.stop().await;
        }
    }

    pub async fn connection(&self) -> Result<Connection, String> {
        if let Ok(mut child) = self.process.try_lock() {
            if let Some(process) = child.as_mut() {
                if !matches!(process.child.try_wait(), Ok(None)) {
                    child.take();
                    *self.status.write().await = Err(DISCONNECTED.into());
                }
            }
        }
        self.status.read().await.clone()
    }
}

struct Process {
    child: Child,
    stdin: ChildStdin,
    connection: Connection,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    port: u16,
}

pub fn bundled_binary(name: &str) -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|_| "Не найден путь приложения.")?;
    let mut path = exe.with_file_name(name);
    if cfg!(windows) {
        path.set_extension("exe");
    }
    Ok(path)
}

fn service_command() -> Result<Command, String> {
    let binary = bundled_binary("companion-service")?;
    if cfg!(debug_assertions) && (tauri::is_dev() || !binary.is_file()) {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
        let target = path.join("app.py");
        if target.is_file() {
            let mut command = Command::new("uv");
            command
                .current_dir(path)
                .args(["run", "--locked", "--python", "3.12", "python"])
                .arg(target);
            return Ok(command);
        }
    }
    if binary.is_file() {
        return Ok(Command::new(binary));
    }
    Err("Исполняемый файл локальной службы отсутствует в пакете.".into())
}

impl Process {
    async fn launch() -> Result<Self, String> {
        let mut secret = [0u8; 32];
        getrandom::fill(&mut secret).map_err(|_| "Не удалось создать секрет сеанса.")?;
        let token = URL_SAFE_NO_PAD.encode(secret);
        let mut command = service_command()?;
        command
            .arg("--desktop")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(if tauri::is_dev() { Stdio::inherit() } else { Stdio::null() })
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        let mut child = command
            .spawn()
            .map_err(|_| "Не удалось запустить локальную службу.")?;
        let mut stdin = child.stdin.take().ok_or(START_ERROR)?;
        let mut stdout = BufReader::new(child.stdout.take().ok_or(START_ERROR)?);
        let handshake = format!("{}\n", json!({ "token": token }));

        let ready = timeout(Duration::from_secs(25), async {
            stdin
                .write_all(handshake.as_bytes())
                .await
                .map_err(|_| START_ERROR)?;
            stdin.flush().await.map_err(|_| START_ERROR)?;
            let mut line = Vec::new();
            (&mut stdout)
                .take(1024)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|_| START_ERROR)?;
            let ready: Ready = serde_json::from_slice(&line).map_err(|_| START_ERROR)?;
            if ready.port == 0 {
                return Err(START_ERROR);
            }
            let client = Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .connect_timeout(Duration::from_secs(3))
                .read_timeout(Duration::from_secs(150))
                .build()
                .map_err(|_| START_ERROR)?;
            let connection = Connection {
                port: ready.port,
                token,
                client,
            };
            let response = connection
                .json(Method::GET, "/api/health", &[], None)
                .await
                .map_err(|_| START_ERROR)?;
            if response.get("status").and_then(Value::as_str) != Some("ok") {
                return Err(START_ERROR);
            }
            Ok(connection)
        })
        .await;
        match ready {
            Ok(Ok(connection)) => Ok(Self {
                child,
                stdin,
                connection,
            }),
            _ => {
                stop_child(&mut child, stdin).await;
                Err(START_ERROR.into())
            }
        }
    }

    async fn stop(mut self) {
        stop_child(&mut self.child, self.stdin).await;
    }
}

async fn stop_child(child: &mut Child, stdin: ChildStdin) {
    drop(stdin);
    if timeout(Duration::from_secs(5), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
}
