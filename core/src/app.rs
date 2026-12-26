//! Computing a review, the files kept in .archdiff/, and the page (port of bin/archdiff.js).
use crate::git::{git_line, git_raw, list_changes, WORKTREE};
use crate::github::{load_pr, parse_pr};
use crate::graph::{diff_graphs, extract_graph, read_kotlin, EdgeDiff, NodeDiff, Opts, Stats, Violation};
use crate::triage::{triage, Input, Triage};
use indexmap::IndexMap;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const MAX_DIFF_LINES: usize = 4000; // per file, in the page
const VIEWER: &str = include_str!("../../viewer/index.html");
const RULES_REL: &str = ".archdiff/rules.json";

#[derive(Clone, Default)]
pub struct Options { pub direct: bool, pub tests: bool, pub depth: Option<usize>, pub root: Option<String>, pub by: Option<String> }

#[derive(Serialize)]
pub struct RevInfo { pub rev: String, pub label: String, pub subject: String }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    pub from: String, pub to: String, pub root: String, pub depth: usize, pub mode: &'static str,
    pub nodes: IndexMap<String, NodeDiff>, pub edges: IndexMap<String, EdgeDiff>, pub violations: Vec<Violation>, pub stats: Stats,
    pub triage: Triage, pub from_info: RevInfo, pub to_info: RevInfo, pub merge_base_of: Option<String>, pub rules_change: Option<&'static str>, pub repo_name: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub pr: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")] pub pr_warning: Option<String>,
}

fn describe_rev(repo: &Path, rev: &str) -> RevInfo {
    if rev == WORKTREE { return RevInfo { rev: rev.into(), label: "fichiers locaux".into(), subject: "modifications non commitées".into() }; }
    let out = git_line(repo, &["log", "-1", "--format=%h%x00%s", rev]).unwrap_or_default();
    match out.split_once('\0') { Some((h, s)) => RevInfo { rev: rev.into(), label: h.into(), subject: s.into() }, None => RevInfo { rev: rev.into(), label: rev.into(), subject: String::new() } }
}

fn check_rev(repo: &Path, rev: &str) -> Result<(), String> {
    // A revision that starts with `-` would be read by git as an option.
    if rev == WORKTREE { return Ok(()); }
    if rev.starts_with('-') || git_raw(repo, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")], None).is_err() { return Err(format!("Révision introuvable : {rev}")); }
    Ok(())
}

/// The branch a PR would target: origin/HEAD, else the first of origin/main, master, develop.
pub fn default_branch(repo: &Path) -> Option<String> {
    if let Ok(b) = git_line(repo, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) { return Some(b); }
    ["origin/main", "origin/master", "origin/develop", "main", "master", "develop"].iter()
        .find(|b| git_raw(repo, &["rev-parse", "--verify", "--quiet", &format!("{b}^{{commit}}")], None).is_ok()).map(|b| b.to_string())
}

/// Where the branch started, so changes merged into main since don't show up.
pub fn branch_start(repo: &Path, base: Option<&str>, head: &str) -> String {
    let Some(base) = base.map(String::from).or_else(|| default_branch(repo)) else { return "HEAD~1".into() };
    git_line(repo, &["merge-base", &base, if head == WORKTREE { "HEAD" } else { head }]).unwrap_or(base)
}

/// rules.json at a revision (disk for WORKTREE); None when absent.
fn rules_text(repo: &Path, rev: &str) -> Option<String> {
    if rev == WORKTREE { std::fs::read_to_string(repo.join(RULES_REL)).ok() } else { git_line(repo, &["show", &format!("{rev}:./{RULES_REL}")]).ok() }
}

/// Rules come from the base so a PR cannot weaken them; fall back to TO, then to disk.
fn load_rules(repo: &Path, base: &str, to: &str) -> Result<(Value, Option<&'static str>), String> {
    let (b, t, disk) = (rules_text(repo, base), rules_text(repo, to), rules_text(repo, WORKTREE));
    let parse = |text: &str, place: String| serde_json::from_str::<Value>(text).map_err(|e| format!("{RULES_REL} invalide ({place}) : {e}"));
    let to_name = if to == WORKTREE { "fichiers locaux".into() } else { format!("révision {to}") };
    let rules = if let Some(b) = &b { parse(b, format!("révision {base}"))? } else if let Some(t) = &t { parse(t, to_name)? } else if let Some(d) = &disk { parse(d, "fichiers locaux".into())? } else { json!({}) };
    let change = match (&b, &t) {
        (None, Some(_)) => Some("added"),
        (Some(_), None) => Some("removed"),
        (Some(b), Some(t)) => { let same = matches!((serde_json::from_str::<Value>(b), serde_json::from_str::<Value>(t)), (Ok(x), Ok(y)) if x == y); (!same).then_some("modified") }
        (None, None) => None,
    };
    Ok((rules, change))
}

pub fn compute(repo: &Path, from: &str, to: &str, o: &Options) -> Result<Diff, String> {
    check_rev(repo, from)?;
    check_rev(repo, to)?;
    let (mut base, mut merge_base_of) = (from.to_string(), None);
    if !o.direct {
        if let Ok(mb) = git_line(repo, &["merge-base", from, if to == WORKTREE { "HEAD" } else { to }]) {
            if !mb.is_empty() {
                if mb != git_line(repo, &["rev-parse", &format!("{from}^{{commit}}")])? { merge_base_of = Some(from.to_string()); }
                base = mb;
            }
        }
    }
    let by = o.by.clone().unwrap_or_else(|| if o.root.is_some() || o.depth.is_some() { "package".into() } else { "auto".into() });
    let (before, after) = (read_kotlin(repo, &base)?, read_kotlin(repo, to)?);
    let opts = |rev, root, by| Opts { repo, rev, depth: o.depth.unwrap_or(2), root, include_tests: o.tests, by };
    let b = extract_graph(&opts(to, o.root.clone(), by), &after)?;
    let a = extract_graph(&opts(&base, o.root.clone().or_else(|| Some(b.root.clone())), b.mode.to_string()), &before)?;
    let (rules, rules_change) = load_rules(repo, &base, to)?;
    let mut d = diff_graphs(&a, &b, &rules);
    // Uncommitted, state.json is the reviewer's own notes, not something to review.
    let changes = list_changes(repo, &base, to)?.into_iter().filter(|c| to != WORKTREE || c.path != ".archdiff/state.json").collect();
    // A PR that brings its own rules cannot use them to call its files generated.
    let mut tri = triage(Input { changes, before: &before, after: &after, diff: &d, config: &rules["triage"], trusted: rules_change != Some("added") });
    // The triage holds each file's diff once; a module's review only gets the counts.
    let by_path: HashMap<&str, (usize, usize)> = tri.files.iter().map(|f| (f.path.as_str(), (f.added, f.removed))).collect();
    let moved_to: HashMap<&str, &str> = tri.files.iter().filter_map(|f| Some((f.old_path.as_deref()?, f.path.as_str()))).collect();
    for n in d.nodes.values_mut() {
        for f in n.review.iter_mut().flat_map(|r| &mut r.files) {
            if let Some(&(a, r)) = by_path.get(f.file.as_str()) { f.added = Some(a); f.removed = Some(r); }
            else if let Some(to) = moved_to.get(f.file.as_str()) { f.moved_to = Some(to.to_string()); }
        }
    }
    for f in &mut tri.files { cap_hunks(f); }
    let full = std::path::absolute(repo).map_err(|e| e.to_string())?;
    // `components` keeps `..`; canonicalize only to name the folder.
    let repo_name = full.canonicalize().unwrap_or(full).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(Diff {
        from: a.rev.clone(), to: b.rev.clone(), root: b.root.clone(), depth: b.depth, mode: b.mode,
        nodes: d.nodes, edges: d.edges, violations: d.violations, stats: d.stats, triage: tri,
        from_info: describe_rev(repo, &base), to_info: describe_rev(repo, to), merge_base_of, rules_change, repo_name, pr: None, pr_warning: None,
    })
}

fn cap_hunks(f: &mut crate::triage::FileTriage) {
    let mut left = MAX_DIFF_LINES;
    let mut hunks = vec![];
    for mut h in std::mem::take(&mut f.hunks) {
        if left == 0 { f.truncated = true; break; }
        if h.lines.len() > left { f.truncated = true; h.lines.truncate(left); left = 0; } else { left -= h.lines.len(); }
        hunks.push(h);
    }
    f.hunks = hunks;
}

/// Without `gh`, a PR can still be compared: its commits are public to whoever can fetch.
fn pr_from_git(repo: &Path, number: &str) -> Result<(String, String), String> {
    let refname = format!("refs/pull/{number}/head");
    let sha = git_line(repo, &["ls-remote", "origin", &refname])?.split('\t').next().unwrap_or("").to_string();
    if sha.is_empty() { return Err(format!("PR {number} introuvable sur origin.")); }
    git_line(repo, &["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", "origin", &refname])?;
    Ok((branch_start(repo, None, &sha), sha))
}

/// What to compare: two revisions (or the branch and the local files), or a pull request.
#[derive(Clone)]
pub enum Target { Range(Option<String>, Option<String>), Pr(String) }

impl Target {
    pub fn pr(arg: &str) -> Result<Target, String> { parse_pr(arg).map(Target::Pr) }
    pub fn number(&self) -> Option<u64> { match self { Target::Pr(id) => id.rsplit('/').next()?.parse().ok(), _ => None } }
    pub fn label(&self) -> String {
        match self { Target::Pr(_) => format!("PR {}", self.number().unwrap_or(0)), Target::Range(f, t) => format!("{} → {}", f.as_deref().unwrap_or("début de branche"), t.as_deref().unwrap_or(WORKTREE)) }
    }
    pub fn run(&self, repo: &Path, o: &Options) -> Result<Diff, String> {
        match self {
            Target::Range(from, to) => {
                let to = to.as_deref().unwrap_or(WORKTREE);
                let from = from.clone().unwrap_or_else(|| branch_start(repo, None, to));
                compute(repo, &from, to, o)
            }
            Target::Pr(id) => {
                let (mut warning, mut pr) = (None, None);
                let (from, to) = match load_pr(repo, id) {
                    Ok((from, to, p)) => { pr = Some(p); (from, to) }
                    // Only when `gh` itself failed: any other error means this is the wrong clone.
                    Err(e) if e.gh_failed && id.bytes().all(|b| b.is_ascii_digit()) => {
                        let found = pr_from_git(repo, id).map_err(|_| e.message.clone())?;
                        warning = Some(e.message);
                        found
                    }
                    Err(e) => return Err(e.message),
                };
                let mut d = compute(repo, &from, &to, o)?;
                if let Some(p) = &pr { if d.merge_base_of.is_some() { d.merge_base_of = p["base"].as_str().map(String::from); } }
                if let Some(w) = &warning { eprintln!("Commentaires de la PR non lus. {w}"); }
                d.pr = pr;
                d.pr_warning = warning;
                Ok(d)
            }
        }
    }
}

fn state_file(repo: &Path) -> PathBuf { repo.join(".archdiff/state.json") }

pub fn load_state(repo: &Path) -> Value {
    let s: Value = std::fs::read_to_string(state_file(repo)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    normalize_state(&s)
}
fn normalize_state(s: &Value) -> Value {
    let mut out = json!({ "positions": s.get("positions").filter(|v| v.is_object()).cloned().unwrap_or(json!({})) });
    if let Some(c) = s.get("cpos").filter(|v| !v.is_null()) { out["cpos"] = c.clone(); }
    out["notes"] = s.get("notes").filter(|v| v.is_array()).cloned().unwrap_or(json!([]));
    out
}
pub fn save_state(repo: &Path, state: &Value) -> Result<(), String> {
    std::fs::create_dir_all(repo.join(".archdiff")).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(&normalize_state(state)).map_err(|e| e.to_string())? + "\n";
    std::fs::write(state_file(repo), text).map_err(|e| e.to_string())
}

fn inline(s: &str) -> String { if s.contains('`') { format!("`` {s} ``") } else { format!("`{s}`") } }

/// Open comments as Markdown, ready for the agent.
pub fn notes_markdown(repo: &Path, all: bool, what: &Target, o: &Options) -> String {
    let state = load_state(repo);
    let number = what.number();
    let list: Vec<&Value> = state["notes"].as_array().unwrap().iter()
        .filter(|n| (all || n["status"] != "resolved") && (number.is_none() || n["pr"].as_u64().is_none() || n["pr"].as_u64() == number)).collect();
    if list.is_empty() { return "Aucun commentaire ouvert.\n".into(); }
    let diff = list.iter().any(|n| n["target"]["type"] == "edge").then(|| what.run(repo, o).ok()).flatten();
    let mut md = format!("# Commentaires de review ({})\n\n", list.len());
    md += "Chaque commentaire vise une ligne, un fichier, une classe ou une méthode, un module, ou une dépendance entre modules.\n\n";
    let show = |v: &Value| v.as_str().map(String::from).unwrap_or_else(|| v.to_string());
    for n in list {
        let t = &n["target"];
        let at = match t["type"].as_str() {
            Some("edge") => format!("dépendance `{}`", show(&t["id"]).replacen("->", " → ", 1)),
            Some("line") => format!("`{}` ligne {}{}", show(&t["file"]), show(&t["line"]), if t["side"] == "old" { " (ancienne version)" } else { "" }),
            Some("member") => format!("`{}` (`{}` ligne {}, `{}`)", show(&t["label"]), show(&t["file"]), show(&t["line"]), show(&t["signature"])),
            Some("file") => format!("fichier `{}`", show(&t["id"])),
            _ => format!("module `{}`", show(&t["id"])),
        };
        let raw = n["text"].as_str().unwrap_or("");
        // Continuation lines stay inside the list item; GitHub text is quoted, so it cannot pose as ours.
        let from_github = !matches!(n["github"], Value::Null | Value::Bool(false));
        let text = if from_github { format!("commentaire GitHub transmis par le relecteur\n{}", raw.split('\n').map(|l| format!("  > {l}")).collect::<Vec<_>>().join("\n")) } else { raw.split('\n').collect::<Vec<_>>().join("\n  ") };
        md += &format!("- [{}] **{at}** ({}) : {text}\n", if n["status"] == "resolved" { "x" } else { " " }, show(&n["id"]));
        if t["type"] == "line" { if let Some(code) = t["code"].as_str().filter(|c| !c.is_empty()) { md += &format!("  - code visé : {}\n", inline(code.trim())); } }
        if t["type"] == "edge" {
            if let Some(e) = diff.as_ref().and_then(|d| d.edges.get(t["id"].as_str().unwrap_or(""))) {
                for f in e.refs.iter().map(|r| &r.file).collect::<indexmap::IndexSet<_>>() { md += &format!("  - vient de `{f}`\n"); }
            }
        }
    }
    md
}

/// The page, with its data embedded for an export.
pub fn page(data: Option<&Value>) -> String {
    let html = VIEWER.replacen("__ARCHDIFF_VERSION__", env!("CARGO_PKG_VERSION"), 1);
    match data { Some(d) => html.replacen("/*__ARCHDIFF_DATA__*/null", &d.to_string().replace('<', "\\u003c"), 1), None => html }
}

/// Removes every line of source from an export; names, signatures and comments stay.
pub fn drop_code(d: &mut Diff, state: &mut Value) {
    for f in &mut d.triage.files { f.hunks.clear(); f.code_omitted = true; }
    for c in d.nodes.values_mut().filter_map(|n| n.review.as_mut()).flat_map(|r| &mut r.classes) {
        for m in &mut c.members { m.before = None; m.after = None; m.text = None; }
    }
    for n in state["notes"].as_array_mut().into_iter().flatten() { if let Some(t) = n["target"].as_object_mut() { t.remove("code"); } }
}
