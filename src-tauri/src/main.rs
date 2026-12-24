//! The desktop app: one window on the routes of `archdiff::server`, served from a custom
//! protocol, so there is no local port and no other page can reach them.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use archdiff::server::{config_dir, State};
use tauri::http::Response;
use tauri::{WebviewUrl, WebviewWindowBuilder};

/// Links leaving archdiff open in the browser: the webview has no tabs.
const LINKS: &str = "document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[href^=\"https://\"]');
  if (!a) return;
  e.preventDefault();
  fetch('/api/open', { method: 'POST', body: JSON.stringify({ url: a.href }) });
}, true);";

/// An app started from the Dock does not get the shell's PATH, where `gh` lives.
fn extend_path() {
    let mut paths: Vec<_> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    for extra in ["/opt/homebrew/bin", "/usr/local/bin"] {
        if !paths.iter().any(|p| p.as_os_str() == extra) { paths.push(extra.into()); }
    }
    if let Ok(joined) = std::env::join_paths(paths) { std::env::set_var("PATH", joined); }
}

fn main() {
    extend_path();
    let state = State::new(config_dir(), None);
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("archdiff", move |_app, request, responder| {
            let state = state.clone();
            std::thread::spawn(move || {
                let target = request.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
                let res = state.handle(request.method().as_str(), &target, request.body());
                let out = Response::builder().status(res.status).header("Content-Type", res.content_type).header("Cache-Control", "no-store").body(res.body);
                responder.respond(out.expect("static headers"));
            });
        })
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol("archdiff://localhost/".parse()?))
                .title("archdiff")
                .inner_size(1200.0, 800.0)
                .min_inner_size(760.0, 520.0)
                .initialization_script(LINKS)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("impossible de démarrer archdiff");
}
