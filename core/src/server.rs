//! The review page served on http://localhost.
use crate::app::{self, Options, Target};
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

pub struct Response { pub status: u16, pub content_type: &'static str, pub body: Vec<u8> }
fn text(status: u16, body: impl Into<String>) -> Response { Response { status, content_type: "text/plain; charset=utf-8", body: body.into().into_bytes() } }
fn html(body: impl Into<String>) -> Response { Response { status: 200, content_type: "text/html; charset=utf-8", body: body.into().into_bytes() } }
fn json_ok(v: &Value) -> Response { Response { status: 200, content_type: "application/json", body: v.to_string().into_bytes() } }

/// The one review being served.
pub struct State { repo: PathBuf, what: Target, options: Options }

impl State {
    pub fn new(repo: PathBuf, what: Target, options: Options) -> Arc<State> { Arc::new(State { repo, what, options }) }

    /// The page, its data and the notes.
    fn route(&self, method: &str, path: &str, body: &[u8]) -> Result<Response, String> {
        let (repo, what, o): (&Path, _, _) = (&self.repo, &self.what, &self.options);
        Ok(match (method, path.trim_start_matches('/')) {
            ("GET", "") => html(app::page(None)),
            ("GET", "api/diff") => json_ok(&serde_json::to_value(what.run(repo, o)?).map_err(|e| e.to_string())?),
            ("GET", "api/state") => json_ok(&app::load_state(repo)),
            ("GET", "api/notes.md") => Response { status: 200, content_type: "text/markdown; charset=utf-8", body: app::notes_markdown(repo, false, what, o).into_bytes() },
            ("PUT", "api/state") => match serde_json::from_slice::<Value>(body) {
                Ok(v) => { app::save_state(repo, &v)?; json_ok(&json!({ "ok": true })) }
                Err(e) => text(400, e.to_string()),
            },
            _ => text(404, "not found"),
        })
    }

    pub fn handle(&self, method: &str, path_and_query: &str, body: &[u8]) -> Response {
        let path = path_and_query.split('?').next().unwrap_or("");
        // A bug must answer the request, not leave the page waiting.
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.route(method, path, body)))
            .unwrap_or_else(|_| Err("Erreur interne pendant l'analyse.".into()))
            .unwrap_or_else(|e| text(500, e))
    }
}

pub fn serve(state: Arc<State>, port: u16, open: bool) -> Result<(), String> {
    let server = tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| {
        format!("le port {port} est déjà pris ou inaccessible ({e}). Essaie --port {}.", port.saturating_add(1))
    })?;
    let url = format!("http://localhost:{port}");
    println!("archdiff : {url}\nCtrl+C pour arrêter.");
    if open && std::env::var_os("CI").is_none() {
        let cmd = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let _ = Command::new(cmd).arg(&url).spawn();
    }
    for mut req in server.incoming_requests() {
        let state = state.clone();
        std::thread::spawn(move || {
            let header = |name: &'static str| req.headers().iter().find(|h| h.field.equiv(name)).map(|h| h.value.as_str().to_string());
            let local = |h: &str| ["localhost", "127.0.0.1"].iter().any(|a| h == *a || h.strip_prefix(a).and_then(|r| r.strip_prefix(':')).is_some_and(|p| p.bytes().all(|b| b.is_ascii_digit())));
            // Another site must not reach this server, by DNS rebinding or a cross-site POST:
            // notes end up in an agent's prompt.
            let foreign = !header("Host").is_some_and(|h| local(&h)) || header("Origin").is_some_and(|o| !o.strip_prefix("http://").is_some_and(local));
            let res = if foreign { text(403, "forbidden") } else {
                let mut body = vec![];
                let _ = req.as_reader().take(5_000_000).read_to_end(&mut body);
                state.handle(req.method().as_str(), req.url(), &body)
            };
            let header = |k: &str, v: &str| tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap();
            let out = tiny_http::Response::from_data(res.body).with_status_code(res.status).with_header(header("Content-Type", res.content_type)).with_header(header("Cache-Control", "no-store"));
            let _ = req.respond(out);
        });
    }
    Ok(())
}
