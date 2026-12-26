use archdiff::app::{self, Options, Target};
use archdiff::{report, server};
use std::path::PathBuf;

const HELP: &str = "archdiff — ce qu'il faut lire dans une PR, et ce qu'elle change à l'architecture

Usage:
  archdiff pr     [BASE | numéro]          revue de ta branche (ou de la PR n°) dans le navigateur
  archdiff serve  [FROM] [TO] [options]    la même chose entre deux révisions (http://localhost:4747)
  archdiff home   [--port N]               l'écran d'accueil dans le navigateur
  archdiff triage [FROM] [TO] [--md|--json]
  archdiff export [FROM] [TO] -o out.html
  archdiff diff   [FROM] [TO] [--json]
  archdiff notes  [FROM] [TO] [--all]
  archdiff report [FROM] [TO] [--out f]

Options: --pr N|URL  --direct  --repo DIR  --by gradle|package  --depth N  --root PKG  --tests
         --port N  --no-open  --no-code  --link URL
";

fn summary(d: &app::Diff) {
    let s = &d.stats;
    if let Some(pr) = &d.pr { println!("PR {} : {}", pr["number"], pr["title"].as_str().unwrap_or("")); }
    let scope = if d.mode == "gradle" { "modules Gradle".to_string() } else { format!("racine {}, profondeur {}", if d.root.is_empty() { "-" } else { &d.root }, d.depth) };
    println!("{}  {} → {}   ({scope})", d.repo_name, d.from_info.label, d.to_info.label);
    if let Some(m) = &d.merge_base_of { println!("base : ancêtre commun avec {m}"); }
    if let Some(c @ ("modified" | "removed")) = d.rules_change {
        println!("ATTENTION : .archdiff/rules.json a été {} dans cette révision ; les règles de la base ont été appliquées.", if c == "removed" { "supprimé" } else { "modifié" });
    }
    println!("modules  +{}  -{}  ~{}     dépendances  +{}  -{}", s.nodes_added, s.nodes_removed, s.nodes_changed, s.edges_added, s.edges_removed);
    for n in d.nodes.values().filter(|n| n.status == "added" || n.status == "removed") { println!("  {} module {}", if n.status == "added" { "+" } else { "-" }, n.id); }
    for n in d.nodes.values().filter(|n| n.status == "changed") { println!("  ~ module {}  (fichiers +{} -{} ~{})", n.id, n.files_added.len(), n.files_removed.len(), n.files_modified.len()); }
    for e in d.edges.values().filter(|e| e.status != "unchanged") { println!("  {} {} → {}", if e.status == "added" { "+" } else { "-" }, e.from, e.to); }
    let t = &d.triage.summary;
    println!("tri      {} à lire  {} à survoler  {} mécaniques   (détail : archdiff triage)", t.read.files, t.skim.files, t.mechanical.files);
    for v in &d.violations { println!("  {} {}: {}{}", if v.new { "!! NOUVEAU" } else { "!" }, v.rule, v.edge, if v.why.is_empty() { String::new() } else { format!(" — {}", v.why) }); }
}

fn run() -> Result<u8, String> {
    let mut args = std::env::args().skip(1);
    let cmd = args.next().unwrap_or_default();
    let (mut pos, mut flags, mut values) = (vec![], std::collections::HashSet::new(), std::collections::HashMap::new());
    while let Some(a) = args.next() {
        match a.as_str() {
            "--json" | "--tests" | "--all" | "--no-open" | "--direct" | "--md" | "--no-code" | "-h" | "--help" => { flags.insert(a.trim_start_matches('-').to_string()); }
            x if x.starts_with("--") || x == "-o" => { // `--pr` alone is reported as an unreadable PR, like the Node version.
                let v = match args.next() { Some(v) => v, None if a == "--pr" => String::new(), None => return Err(format!("{a} attend une valeur")) }; values.insert(a.trim_start_matches('-').to_string(), v); }
            _ => pos.push(a),
        }
    }
    if matches!(cmd.as_str(), "--version" | "-v" | "version") { println!("{}", env!("CARGO_PKG_VERSION")); return Ok(0); }
    if cmd.is_empty() || flags.contains("h") || flags.contains("help") { print!("{HELP}"); return Ok(0); }
    let repo = PathBuf::from(values.get("repo").map(String::as_str).unwrap_or("."));
    let depth = values.get("depth").map(|d| d.parse().map_err(|_| "--depth attend un nombre".to_string())).transpose()?;
    let o = Options { direct: flags.contains("direct"), tests: flags.contains("tests"), depth, root: values.get("root").cloned(), by: values.get("by").cloned() };
    let port: u16 = values.get("port").map(|p| p.parse().map_err(|_| "--port attend un nombre".to_string())).transpose()?.unwrap_or(4747);
    if cmd == "home" { server::serve(server::State::new(server::config_dir(), None), port, !flags.contains("no-open"))?; return Ok(0); }
    let mut pr = values.get("pr").cloned();
    if cmd == "pr" && !pos.is_empty() {
        let a = pos.remove(0);
        let number = a.strip_prefix('#').unwrap_or(&a);
        if (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())) || a.starts_with("https:") { pr = Some(a); } else { pos.insert(0, a); }
    }
    let what = match pr {
        Some(p) => { if !pos.is_empty() { return Err("--pr choisit déjà les révisions : enlève FROM et TO.".into()); } Target::pr(&p)? }
        None => Target::Range(pos.first().cloned(), pos.get(1).cloned()),
    };
    match cmd.as_str() {
        "diff" => {
            let d = what.run(&repo, &o)?;
            if flags.contains("json") { println!("{}", serde_json::to_string_pretty(&d).map_err(|e| e.to_string())?); } else { summary(&d); }
            return Ok(u8::from(d.stats.new_violations > 0));
        }
        "triage" => {
            let d = what.run(&repo, &o)?;
            if flags.contains("json") { println!("{}", serde_json::to_string_pretty(&d.triage).map_err(|e| e.to_string())?); }
            else if flags.contains("md") { print!("{}", report::triage_markdown(&d.triage)); }
            else { print!("{}", report::triage_text(&d)); }
        }
        "report" => {
            let d = what.run(&repo, &o)?;
            let md = report::report_markdown(&d, values.get("link").map(String::as_str));
            match values.get("out") { Some(f) => { std::fs::write(f, md).map_err(|e| e.to_string())?; println!("Rapport : {f}"); } None => print!("{md}") }
            return Ok(u8::from(d.stats.new_violations > 0));
        }
        "export" => {
            let mut d = what.run(&repo, &o)?;
            let mut state = app::load_state(&repo);
            if flags.contains("no-code") { app::drop_code(&mut d, &mut state); }
            let out = values.get("o").or(values.get("out")).cloned().unwrap_or_else(|| "archdiff.html".into());
            std::fs::write(&out, app::page(Some(&serde_json::json!({ "diff": d, "state": state })))).map_err(|e| e.to_string())?;
            println!("Exporté : {out}");
        }
        "notes" => print!("{}", app::notes_markdown(&repo, flags.contains("all"), &what, &o)),
        "pr" | "serve" => server::serve(server::State::new(server::config_dir(), Some((repo, what, o))), port, !flags.contains("no-open"))?,
        _ => { print!("{HELP}"); return Ok(2); }
    }
    Ok(0)
}

fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(run().unwrap_or_else(|e| { eprintln!("archdiff : {e}"); 2 }))
}
