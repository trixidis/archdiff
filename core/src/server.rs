//! The routes behind the home screen and the review page. The desktop app calls `handle`
//! from its custom protocol; `serve` puts the same routes on http://localhost.
use crate::app::{self, Options, Target};
use crate::git::{git_line, WORKTREE};
use crate::github;
use crate::symbols::Index;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

const HOME: &str = include_str!("../home.html");

pub struct Response { pub status: u16, pub content_type: &'static str, pub body: Vec<u8> }
fn text(status: u16, body: impl Into<String>) -> Response { Response { status, content_type: "text/plain; charset=utf-8", body: body.into().into_bytes() } }
fn html(body: impl Into<String>) -> Response { Response { status: 200, content_type: "text/html; charset=utf-8", body: body.into().into_bytes() } }
fn json_ok(v: &Value) -> Response { Response { status: 200, content_type: "application/json", body: v.to_string().into_bytes() } }

pub struct State {
    config: PathBuf,
    /// `serve`: one review only, at `/`.
    fixed: Option<(PathBuf, Target, Options)>,
    repos: Mutex<()>,
    analyses: Mutex<HashMap<String, Value>>,
    /// The two revisions of each open review, and the symbols read from them.
    revisions: Mutex<HashMap<String, (String, String)>>,
    indexes: Mutex<HashMap<String, Arc<Index>>>,
}

pub fn config_dir() -> PathBuf {
    std::env::var_os("ARCHDIFF_HOME").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".archdiff"))
}

fn repo_id(path: &str) -> String { Sha1::digest(path).iter().take(5).map(|b| format!("{b:02x}")).collect() }

fn query(q: &str) -> HashMap<String, String> {
    let decode = |s: &str| {
        let b = s.as_bytes();
        let (mut out, mut i) = (vec![], 0);
        while i < b.len() {
            let hex = (b[i] == b'%').then(|| s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok())).flatten();
            match hex { Some(c) => { out.push(c); i += 3; } None => { out.push(if b[i] == b'+' { b' ' } else { b[i] }); i += 1; } }
        }
        String::from_utf8_lossy(&out).into_owned()
    };
    q.split('&').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.to_string(), decode(v))).collect()
}

impl State {
    pub fn new(config: PathBuf, fixed: Option<(PathBuf, Target, Options)>) -> Arc<State> {
        Arc::new(State { config, fixed, repos: Mutex::new(()), analyses: Mutex::new(HashMap::new()), revisions: Default::default(), indexes: Default::default() })
    }

    fn repo_paths(&self) -> Vec<String> {
        std::fs::read_to_string(self.config.join("repos.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }
    fn set_repo_paths(&self, paths: &[String]) -> Result<(), String> {
        std::fs::create_dir_all(&self.config).map_err(|e| e.to_string())?;
        std::fs::write(self.config.join("repos.json"), serde_json::to_string_pretty(paths).unwrap() + "\n").map_err(|e| e.to_string())
    }
    fn repo(&self, id: &str) -> Result<PathBuf, String> {
        self.repo_paths().into_iter().find(|p| repo_id(p) == id).map(PathBuf::from).ok_or_else(|| "Dépôt inconnu.".into())
    }

    fn repos_json(&self) -> Value {
        let list: Vec<Value> = self.repo_paths().iter().map(|p| {
            let path = Path::new(p);
            let slug = github::remote_slugs(path).into_iter().find(|r| r.1 == "origin").map(|r| r.0);
            json!({ "id": repo_id(p), "path": p, "name": path.file_name().map(|n| n.to_string_lossy().into_owned()),
                "branch": git_line(path, &["rev-parse", "--abbrev-ref", "HEAD"]).ok(), "slug": slug, "missing": !path.is_dir() })
        }).collect();
        json!(list)
    }

    fn add_repo(&self, raw: &str) -> Result<Value, String> {
        let raw = raw.trim();
        let expanded = match raw.strip_prefix("~/") { Some(rest) => PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(rest), None => PathBuf::from(raw) };
        if !expanded.is_absolute() { return Err("Donne le chemin complet du dossier.".into()); }
        let top = git_line(&expanded, &["rev-parse", "--show-toplevel"]).map_err(|_| format!("Ce dossier n'est pas un dépôt Git : {raw}"))?;
        let _guard = self.repos.lock().unwrap();
        let mut paths = self.repo_paths();
        if !paths.contains(&top) { paths.push(top.clone()); self.set_repo_paths(&paths)?; }
        Ok(json!({ "id": repo_id(&top) }))
    }

    fn prs(&self, repo: &Path) -> Value {
        let fields = "number,title,author,updatedAt,headRefName,baseRefName,headRefOid,url,isDraft";
        match github::gh(repo, &["pr", "list", "--limit", "30", "--json", fields]) {
            Ok(out) => json!({ "prs": serde_json::from_str::<Value>(&out).unwrap_or(json!([])) }),
            Err(e) => json!({ "prs": [], "error": e.message }),
        }
    }

    /// Uncommitted files and commits ahead of the branch a PR would target.
    fn local(&self, repo: &Path) -> Value {
        let start = app::branch_start(repo, None, "HEAD");
        let count = |args: &[&str]| crate::git::git(repo, args).map(|o| o.lines().count()).unwrap_or(0);
        let tracked = count(&["diff", "--name-only", &start, "--"]);
        let untracked = count(&["ls-files", "--others", "--exclude-standard"]);
        json!({ "branch": git_line(repo, &["rev-parse", "--abbrev-ref", "HEAD"]).ok(), "files": tracked + untracked })
    }

    /// What the home screen shows about one review. Cached by the PR's head commit.
    fn analysis(&self, repo: &Path, what: &str, head: Option<&String>) -> Result<Value, String> {
        let key = head.map(|h| format!("{}\0{what}\0{h}", repo.display()));
        if let Some(v) = key.as_ref().and_then(|k| self.analyses.lock().unwrap().get(k).cloned()) { return Ok(v); }
        let target = if what == "local" { Target::Range(None, Some(WORKTREE.into())) } else { Target::pr(what)? };
        let d = target.run(repo, &Options::default())?;
        let t = &d.triage.summary;
        let edges: Vec<Value> = d.edges.values().filter(|e| e.status != "unchanged").map(|e| json!({ "from": e.from, "to": e.to, "status": e.status })).collect();
        let modules: Vec<Value> = d.nodes.values().filter(|n| n.status != "unchanged").map(|n| json!({ "id": n.id, "status": n.status })).collect();
        let first: Vec<Value> = d.triage.files.iter().filter(|f| f.level == "read").take(6).map(|f| json!({ "path": f.path, "why": f.reasons.first().map(|r| r.text.replace('`', "")), "level": f.reasons.first().map(|r| r.level) })).collect();
        let v = json!({ "read": t.read.files, "skim": t.skim.files, "mechanical": t.mechanical.files, "files": t.total.files,
            "violations": d.stats.new_violations, "modules": modules, "edges": edges, "first": first,
            "from": d.from_info.label, "to": d.to_info.label, "warning": d.pr_warning });
        if let Some(k) = key { self.analyses.lock().unwrap().insert(k, v.clone()); }
        Ok(v)
    }

    fn revisions_of(&self, repo: &Path, what: &Target, o: &Options) -> Result<(String, String), String> {
        let key = format!("{}\0{}", repo.display(), what.label());
        if let Some(r) = self.revisions.lock().unwrap().get(&key) { return Ok(r.clone()); }
        let d = what.run(repo, o)?;
        self.revisions.lock().unwrap().insert(key, (d.from.clone(), d.to.clone()));
        Ok((d.from, d.to))
    }

    /// The symbols of one side of a review, read on first use.
    fn index(&self, repo: &Path, what: &Target, o: &Options, side: &str) -> Result<Arc<Index>, String> {
        let (from, to) = self.revisions_of(repo, what, o)?;
        let rev = if side == "old" { from } else { to };
        let key = format!("{}\0{rev}", repo.display());
        if let Some(i) = self.indexes.lock().unwrap().get(&key) { return Ok(i.clone()); }
        let built = Arc::new(Index::build(repo, &rev)?);
        self.indexes.lock().unwrap().insert(key, built.clone());
        Ok(built)
    }

    /// The routes of one review: the page, its data and the notes.
    fn review(&self, repo: &Path, what: &Target, o: &Options, method: &str, path: &str, q: &HashMap<String, String>, body: &[u8]) -> Result<Response, String> {
        let arg = |k: &str| q.get(k).map(String::as_str).unwrap_or("");
        Ok(match (method, path) {
            ("GET", "") => html(app::page(None)),
            ("GET", "api/diff") => {
                let d = what.run(repo, o)?;
                // A reload shows new commits and local edits: forget what was read before.
                self.revisions.lock().unwrap().insert(format!("{}\0{}", repo.display(), what.label()), (d.from.clone(), d.to.clone()));
                self.indexes.lock().unwrap().retain(|k, _| !k.starts_with(&format!("{}\0", repo.display())));
                json_ok(&serde_json::to_value(d).map_err(|e| e.to_string())?)
            }
            ("GET", "api/symbol") => {
                let found = self.index(repo, what, o, arg("side"))?.lookup(arg("file"), arg("line").parse().unwrap_or(0), arg("name"));
                json_ok(&serde_json::to_value(found).map_err(|e| e.to_string())?)
            }
            ("GET", "api/source") => match self.index(repo, what, o, arg("side"))?.source(arg("file")) {
                Some(code) => json_ok(&json!({ "text": code })),
                None => text(404, "fichier absent de cette révision"),
            },
            ("GET", "api/state") => json_ok(&app::load_state(repo)),
            ("GET", "api/notes.md") => Response { status: 200, content_type: "text/markdown; charset=utf-8", body: app::notes_markdown(repo, false, what, o).into_bytes() },
            ("PUT", "api/state") => match serde_json::from_slice::<Value>(body) {
                Ok(v) => { app::save_state(repo, &v)?; json_ok(&json!({ "ok": true })) }
                Err(e) => text(400, e.to_string()),
            },
            _ => text(404, "not found"),
        })
    }

    fn route(&self, method: &str, path: &str, q: &HashMap<String, String>, body: &[u8]) -> Result<Response, String> {
        let body_json = || serde_json::from_slice::<Value>(body).unwrap_or_default();
        if let Some((repo, what, o)) = &self.fixed {
            return self.review(repo, what, o, method, path.trim_start_matches('/'), q, body);
        }
        if let Some(rest) = path.strip_prefix("/r/") {
            let mut parts = rest.splitn(3, '/');
            let (Some(id), Some(what), Some(tail)) = (parts.next(), parts.next(), parts.next()) else { return Ok(text(404, "not found")) };
            let target = if what == "local" { Target::Range(None, None) } else { Target::pr(what)? };
            return self.review(&self.repo(id)?, &target, &Options::default(), method, tail, q, body);
        }
        let arg = |k: &str| q.get(k).map(String::as_str).unwrap_or("");
        Ok(match (method, path) {
            ("GET", "/") => html(HOME),
            ("GET", "/api/repos") => json_ok(&self.repos_json()),
            ("POST", "/api/repos") => json_ok(&self.add_repo(body_json()["path"].as_str().unwrap_or(""))?),
            ("DELETE", "/api/repos") => {
                let _guard = self.repos.lock().unwrap();
                let paths: Vec<String> = self.repo_paths().into_iter().filter(|p| repo_id(p) != arg("repo")).collect();
                self.set_repo_paths(&paths)?;
                json_ok(&json!({ "ok": true }))
            }
            ("GET", "/api/prs") => json_ok(&self.prs(&self.repo(arg("repo"))?)),
            ("GET", "/api/local") => json_ok(&self.local(&self.repo(arg("repo"))?)),
            ("GET", "/api/analysis") => json_ok(&self.analysis(&self.repo(arg("repo"))?, arg("pr"), q.get("head"))?),
            // The system's folder chooser.
            ("POST", "/api/pick") => {
                let out = Command::new("osascript").args(["-e", "POSIX path of (choose folder with prompt \"Choisis un dépôt Git\")"]).output().map_err(|e| e.to_string())?;
                json_ok(&json!({ "path": out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()) }))
            }
            // Links that leave archdiff open in the browser.
            ("POST", "/api/open") => {
                let url = body_json()["url"].as_str().unwrap_or("").to_string();
                if !url.starts_with("https://") { return Ok(text(400, "adresse refusée")); }
                Command::new("open").arg(url).spawn().map_err(|e| e.to_string())?;
                json_ok(&json!({ "ok": true }))
            }
            _ => text(404, "not found"),
        })
    }

    pub fn handle(&self, method: &str, path_and_query: &str, body: &[u8]) -> Response {
        let (path, q) = path_and_query.split_once('?').unwrap_or((path_and_query, ""));
        // A bug must answer the request, not leave the page waiting.
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.route(method, path, &query(q), body)))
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
