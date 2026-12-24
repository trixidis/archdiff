//! Package or module dependency graph of Kotlin sources, and the diff of two graphs (port of src/graph.js).
use crate::git::{git, git_raw, WORKTREE};
use crate::gradle::{module_of, read_gradle_project, Module};
use crate::kotlin::{parse_kotlin, Class, Member};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde::Serialize;
use sha1::{Digest, Sha1};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::LazyLock;

/// Close to JavaScript's localeCompare on identifiers and paths: symbols, digits, then
/// letters without regard to case; lowercase first when nothing else differs.
pub fn loc_cmp(a: &str, b: &str) -> Ordering {
    let key = |c: char| (if c.is_alphabetic() { 2 } else if c.is_numeric() { 1 } else { 0 }, c.to_lowercase().next().unwrap_or(c));
    a.chars().map(key).cmp(b.chars().map(key)).then_with(|| b.cmp(a))
}

fn list_all_files(repo: &Path, rev: &str) -> Result<Vec<String>, String> {
    let split = |s: String| s.split('\0').filter(|f| !f.is_empty()).map(String::from).collect::<Vec<_>>();
    if rev == WORKTREE {
        let out = git(repo, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"])?;
        return Ok(split(out).into_iter().filter(|f| repo.join(f).exists()).collect());
    }
    Ok(split(git(repo, &["ls-tree", "-r", "-z", "--name-only", rev])?))
}

fn read_files(repo: &Path, rev: &str, files: &[String]) -> Result<Vec<(String, String)>, String> {
    if rev == WORKTREE {
        return files.iter().map(|f| std::fs::read(repo.join(f)).map(|b| (f.clone(), String::from_utf8_lossy(&b).into_owned())).map_err(|e| format!("{f} : {e}"))).collect();
    }
    // One `git cat-file --batch` call; `./` keeps paths relative to --repo when it is a subdirectory.
    let input: String = files.iter().map(|f| format!("{rev}:./{f}\n")).collect();
    let buf = git_raw(repo, &["cat-file", "--batch"], Some(input))?;
    let mut out = vec![];
    let mut pos = 0;
    for f in files {
        let Some(nl) = buf.get(pos..).and_then(|r| r.iter().position(|c| *c == b'\n')).map(|k| pos + k) else { break };
        let header = String::from_utf8_lossy(&buf[pos..nl]).into_owned();
        pos = nl + 1;
        let mut words = header.rsplit(' ');
        let (size, kind) = (words.next(), words.next());
        let (Some(Ok(size)), Some("blob")) = (size.map(|s| s.parse::<usize>()), kind) else { continue };
        out.push((f.clone(), String::from_utf8_lossy(&buf[pos..pos + size]).into_owned()));
        pos += size + 1;
    }
    Ok(out)
}

/// Every Kotlin source of a revision, tests included.
pub fn read_kotlin(repo: &Path, rev: &str) -> Result<Vec<(String, String)>, String> {
    let files: Vec<String> = list_all_files(repo, rev)?.into_iter().filter(|f| f.ends_with(".kt")).collect();
    read_files(repo, rev, &files)
}

const SEG: &str = r"(?:[A-Za-z0-9_]+|`[^`\n]+`)";
static PKG_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?m)^[ \t]*package[ \t]+({SEG}(?:\.{SEG})*)")).unwrap());
static IMPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?m)^[ \t]*import[ \t]+({SEG}(?:\.{SEG})*)(\.\*)?(?:[ \t]+as[ \t]+{SEG})?[ \t]*;?[ \t]*(?://.*|/\*.*?\*/[ \t]*)?\r?$")).unwrap()
});
static TEST_DIR: LazyLock<[Regex; 3]> = LazyLock::new(|| [
    Regex::new(r"(^|/)(test|androidTest|commonTest|androidUnitTest|iosTest|jvmTest|testFixtures)(/|$)").unwrap(),
    Regex::new(r"(^|/)src/[^/]*[tT]est[^/]*/").unwrap(),
    Regex::new(r"(^|/)src/[^/]*[bB]enchmark[^/]*/").unwrap(),
]);
static SOURCE_SET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"src/([^/]+)/").unwrap());
static TYPEALIAS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^\s*(?:(?:public|internal|private)\s+)?typealias\s+([A-Za-z0-9_]+)").unwrap());
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());

pub fn is_test_path(f: &str) -> bool { TEST_DIR.iter().any(|r| r.is_match(f)) }
fn source_set_of(f: &str) -> String { SOURCE_SET.captures(f).map(|m| m[1].into()).unwrap_or_else(|| "main".into()) }

fn guess_root(pkgs: &[&str]) -> String {
    if pkgs.is_empty() { return String::new(); }
    let distinct: HashSet<&&str> = pkgs.iter().collect();
    if distinct.len() == 1 { return pkgs[0].rsplit_once('.').map(|x| x.0).unwrap_or("").into(); }
    let mut root = String::new();
    loop {
        let mut counts: IndexMap<&str, usize> = IndexMap::new();
        for p in pkgs {
            let rest = if root.is_empty() { Some(*p) } else { p.strip_prefix(root.as_str()).and_then(|r| r.strip_prefix('.')) };
            let Some(rest) = rest.filter(|r| !r.is_empty()) else { continue };
            *counts.entry(rest.split('.').next().unwrap()).or_default() += 1;
        }
        let best = counts.iter().fold(None::<(&&str, &usize)>, |b, x| match b { Some(b) if b.1 >= x.1 => Some(b), _ => Some(x) });
        let Some((seg, count)) = best else { return root };
        if (*count as f64) < 0.9 * pkgs.len() as f64 { return root; }
        let next = if root.is_empty() { seg.to_string() } else { format!("{root}.{seg}") };
        // Stop before descending into a leaf package: modules must still split below the root.
        let below = format!("{next}.");
        if !pkgs.iter().any(|p| p.starts_with(&below)) { return root; }
        root = next;
    }
}

#[derive(Clone, Serialize)]
pub struct Ref { pub file: String, pub import: String }
#[derive(Default)]
pub struct Node {
    pub id: String, pub layer: String, pub label: Option<String>, pub gradle_path: Option<String>,
    pub files: Vec<String>, pub loc: usize, pub source_sets: Vec<String>, pub hashes: HashMap<String, String>,
    pub build_file: Option<Option<String>>,
}
pub struct Edge { pub id: String, pub from: String, pub to: String, pub weight: usize, pub refs: Vec<Ref>, pub gradle: bool, pub configs: Vec<String> }
pub struct Graph {
    pub rev: String, pub root: String, pub depth: usize, pub mode: &'static str,
    pub nodes: IndexMap<String, Node>, pub edges: IndexMap<String, Edge>,
    /// File contents, used to diff declarations.
    pub sources: HashMap<String, String>,
}

pub struct Opts<'a> { pub repo: &'a Path, pub rev: &'a str, pub depth: usize, pub root: Option<String>, pub include_tests: bool, pub by: String }

struct Parsed<'a> { file: &'a str, pkg: String, imports: Vec<(String, bool)>, loc: usize, src: &'a str }

// CRLF-normalised, so a Windows checkout does not look like an edit.
fn hash(t: &str) -> String { Sha1::digest(t.replace("\r\n", "\n")).iter().take(6).map(|b| format!("{b:02x}")).collect() }

fn new_edge(from: &str, to: &str) -> Edge { Edge { id: format!("{from}->{to}"), from: from.into(), to: to.into(), weight: 0, refs: vec![], gradle: false, configs: vec![] } }

fn add_file(n: &mut Node, sources: &mut HashMap<String, String>, p: &Parsed) {
    n.files.push(p.file.into()); n.loc += p.loc;
    sources.insert(p.file.into(), p.src.into());
    n.hashes.insert(p.file.into(), hash(p.src));
    let ss = source_set_of(p.file);
    if !n.source_sets.contains(&ss) { n.source_sets.push(ss); }
}
fn add_ref(edges: &mut IndexMap<String, Edge>, from: &str, to: &str, file: &str, import: &str) {
    let e = edges.entry(format!("{from}->{to}")).or_insert_with(|| new_edge(from, to));
    e.weight += 1;
    if e.refs.len() < 50 { e.refs.push(Ref { file: file.into(), import: import.into() }); }
}

pub fn extract_graph(o: &Opts, kotlin: &[(String, String)]) -> Result<Graph, String> {
    let all = list_all_files(o.repo, o.rev)?;
    let parsed: Vec<Parsed> = kotlin.iter().filter(|(f, _)| o.include_tests || !is_test_path(f)).filter_map(|(file, src)| {
        let pkg = PKG_RE.captures(src)?[1].replace('`', "");
        let imports = IMPORT_RE.captures_iter(src).map(|m| (m[1].replace('`', ""), m.get(2).is_some())).collect();
        Some(Parsed { file, pkg, imports, loc: src.split('\n').count(), src })
    }).collect();
    if o.by != "package" {
        let read_one = |f: &str| read_files(o.repo, o.rev, &[f.to_string()]).ok().and_then(|r| r.into_iter().next()).map(|x| x.1);
        if let Some(mods) = read_gradle_project(&read_one, &all) { return Ok(gradle_graph(o, &mods, &parsed)); }
        if o.by == "gradle" { return Err("Pas de projet Gradle multi-modules (settings.gradle[.kts] avec au moins 2 include).".into()); }
    }
    let pkg_set: HashSet<&str> = parsed.iter().map(|p| p.pkg.as_str()).collect();
    let root = o.root.clone().unwrap_or_else(|| guess_root(&parsed.iter().map(|p| p.pkg.as_str()).collect::<Vec<_>>()));
    let node_of = |pkg: &str| -> Option<String> {
        let rel = if root.is_empty() { pkg } else if pkg == root { "" } else { pkg.strip_prefix(root.as_str())?.strip_prefix('.')? };
        Some(if rel.is_empty() { "(root)".into() } else { rel.split('.').take(o.depth).collect::<Vec<_>>().join(".") })
    };
    // Longest prefix of the import that is a package.
    let resolve = |name: &str, wildcard: bool| -> Option<String> {
        if wildcard && pkg_set.contains(name) { return Some(name.into()); }
        let parts: Vec<&str> = name.split('.').collect();
        (1..parts.len()).rev().map(|i| parts[..i].join(".")).find(|c| pkg_set.contains(c.as_str()))
    };
    let (mut nodes, mut edges, mut sources) = (IndexMap::<String, Node>::new(), IndexMap::new(), HashMap::new());
    for p in &parsed {
        let Some(from) = node_of(&p.pkg) else { continue };
        let n = nodes.entry(from.clone()).or_insert_with(|| Node { id: from.clone(), layer: from.split('.').next().unwrap().into(), ..Default::default() });
        add_file(n, &mut sources, p);
        for (name, wildcard) in &p.imports {
            let Some(to) = resolve(name, *wildcard).and_then(|t| node_of(&t)) else { continue };
            if to != from { add_ref(&mut edges, &from, &to, p.file, name); }
        }
    }
    Ok(Graph { rev: o.rev.into(), root, depth: o.depth, mode: "package", nodes, edges, sources })
}

/// One node per Gradle module. Edges come from imports and from project() dependencies.
fn gradle_graph(o: &Opts, mods: &[Module], parsed: &[Parsed]) -> Graph {
    let (mut nodes, mut edges, mut sources) = (IndexMap::<String, Node>::new(), IndexMap::new(), HashMap::new());
    for m in mods {
        let id = m.path[1..].to_string();
        let segs: Vec<&str> = id.split(':').collect();
        let mut n = Node { id: id.clone(), layer: if segs.len() > 1 { segs[0].into() } else { "(racine)".into() }, label: Some(if segs.len() > 1 { segs[1..].join(":") } else { id.clone() }), gradle_path: Some(m.path.clone()), build_file: Some(m.build_file.clone()), ..Default::default() };
        if let (Some(f), Some(t)) = (&m.build_file, &m.build_text) { sources.insert(f.clone(), t.clone()); n.hashes.insert(f.clone(), hash(t)); }
        nodes.insert(id, n);
    }
    // Which module declares each top-level symbol?
    let mut fqn: HashMap<String, IndexSet<String>> = HashMap::new();
    let mut pkg_mods: HashMap<&str, IndexSet<String>> = HashMap::new();
    let owned: Vec<Option<String>> = parsed.iter().map(|p| module_of(mods, p.file).map(|m| m[1..].to_string())).collect();
    for (p, module) in parsed.iter().zip(&owned) {
        let Some(module) = module else { continue };
        pkg_mods.entry(&p.pkg).or_default().insert(module.clone());
        let mut add = |name: &str| { fqn.entry(format!("{}.{name}", p.pkg)).or_default().insert(module.clone()); };
        for c in parse_kotlin(p.src, "file.kt") {
            if c.kind == "file" { for m in &c.members { add(m.name.rsplit('.').next().unwrap()); } }
            else if !c.name.contains('.') { add(&c.name); }
        }
        for m in TYPEALIAS.captures_iter(p.src) { add(&m[1]); }
    }
    let declared: HashMap<String, HashSet<String>> = mods.iter().map(|m| (m.path[1..].to_string(), m.deps.iter().filter(|d| o.include_tests || !d.test).map(|d| d.to[1..].to_string()).collect())).collect();
    let resolve = |from: &str, name: &str, wildcard: bool| -> Option<String> {
        let set = if wildcard { pkg_mods.get(name) } else {
            let parts: Vec<&str> = name.split('.').collect();
            (2..=parts.len()).rev().find_map(|i| fqn.get(&parts[..i].join(".")))
        }?;
        if set.contains(from) { return None; }
        if set.len() == 1 { return set.first().cloned(); }
        // Same symbol in several modules: prefer the one the module depends on.
        set.iter().find(|m| declared[from].contains(*m)).or_else(|| set.iter().min()).cloned()
    };
    for (p, module) in parsed.iter().zip(&owned) {
        let Some(module) = module else { continue };
        add_file(nodes.get_mut(module).unwrap(), &mut sources, p);
        for (name, wildcard) in &p.imports {
            if let Some(to) = resolve(module, name, *wildcard) { add_ref(&mut edges, module, &to, p.file, name); }
        }
    }
    for m in mods {
        for d in &m.deps {
            if d.test && !o.include_tests { continue; }
            let (from, to) = (&m.path[1..], &d.to[1..]);
            let e = edges.entry(format!("{from}->{to}")).or_insert_with(|| new_edge(from, to));
            e.gradle = true;
            if !e.configs.contains(&d.config) { e.configs.push(d.config.clone()); }
        }
    }
    Graph { rev: o.rev.into(), root: String::new(), depth: 0, mode: "gradle", nodes, edges, sources }
}

pub fn glob_to_re(glob: &str) -> Regex { Regex::new(&format!("^{}$", glob.split('*').map(regex::escape).collect::<Vec<_>>().join(".*"))).unwrap() }

#[derive(Clone, Serialize)]
pub struct Violation {
    pub edge: String, pub rule: String, pub why: String, pub new: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edges: Option<Vec<String>>,
}

fn check_rules(g: &Graph, rules: &serde_json::Value) -> Vec<Violation> {
    let mut out = vec![];
    for r in rules["forbid"].as_array().into_iter().flatten() {
        let (from, to) = (r["from"].as_str().unwrap_or(""), r["to"].as_str().unwrap_or(""));
        let (f, t) = (glob_to_re(from), glob_to_re(to));
        for e in g.edges.values() {
            if f.is_match(&e.from) && t.is_match(&e.to) { out.push(Violation { edge: e.id.clone(), rule: format!("{from} ↛ {to}"), why: r["why"].as_str().unwrap_or("").into(), new: false, edges: None }); }
        }
    }
    out
}

// ---------- class and member review ----------
const MAX_LINES: usize = 400;
fn norm(t: &str) -> String { SPACES.replace_all(t, " ").trim().to_string() }
fn head_lines(t: &str, max: usize) -> String { t.split('\n').take(max).collect::<Vec<_>>().join("\n") }
fn cap(t: &str) -> String { if t.split('\n').count() > MAX_LINES { head_lines(t, MAX_LINES) + "\n…" } else { t.into() } }

#[derive(Clone)]
struct Declared { class: Class, key: String, file: String }

fn decls_of(g: &Graph, files: &[String]) -> IndexMap<String, Declared> {
    let mut out = IndexMap::new();
    for f in files {
        let Some(src) = g.sources.get(f) else { continue };
        for c in parse_kotlin(src, f.rsplit('/').next().unwrap()) {
            let key = if c.kind == "file" { format!("(fichier) {}", c.name) } else { c.name.clone() };
            out.entry(key.clone()).or_insert(Declared { class: c, key, file: f.clone() });
        }
    }
    out
}

fn key_members(members: &[Member]) -> IndexMap<String, &Member> {
    let base = |m: &Member| format!("{}:{}", if m.kind == "val" || m.kind == "var" { "prop" } else { &m.kind }, m.name);
    let mut count: HashMap<String, usize> = HashMap::new();
    for m in members { *count.entry(base(m)).or_default() += 1; }
    members.iter().map(|m| { let b = base(m); (if count[&b] > 1 { format!("{b}({})", m.param_types) } else { b }, m) }).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewMember {
    pub key: String, pub kind: String, pub name: String, pub signature: String, pub visibility: String, pub line: usize, pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")] pub signature_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub line_before: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")] pub after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub api: Option<Option<&'static str>>,
}

fn diff_members(before: &[Member], after: &[Member]) -> Vec<ReviewMember> {
    let (a, b) = (key_members(before), key_members(after));
    let entry = |key: &str, m: &Member, status| ReviewMember { key: key.into(), kind: m.kind.clone(), name: m.name.clone(), signature: m.signature.clone(), visibility: m.visibility.clone(), line: m.line, status, signature_before: None, line_before: None, after: None, before: None, text: None, api: None };
    let mut out = vec![];
    for (key, m) in &b {
        let o = a.get(key);
        let status = match o { None => "added", Some(o) if o.signature != m.signature => "signature", Some(o) if norm(&o.text) != norm(&m.text) => "body", _ => "unchanged" };
        let mut e = entry(key, m, status);
        if let Some(o) = o { if o.signature != m.signature { e.signature_before = Some(o.signature.clone()); } e.line_before = Some(o.line); }
        if status != "unchanged" { e.after = Some(cap(&m.text)); e.before = o.map(|o| cap(&o.text)); }
        else { e.text = Some(if !m.text.is_empty() && m.text.split('\n').count() <= 120 { m.text.clone() } else { head_lines(&cap(&m.text), 120) + "\n…" }); }
        out.push(e);
    }
    for (key, o) in &a {
        if !b.contains_key(key) { let mut e = entry(key, o, "removed"); e.before = Some(cap(&o.text)); out.push(e); }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewClass {
    pub key: String, pub name: String, pub kind: String, pub file: String, pub line: usize, pub status: &'static str, pub signature: String, pub members: Vec<ReviewMember>,
    #[serde(skip_serializing_if = "Option::is_none")] pub signature_before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub api: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiItem {
    pub cls: String, pub cls_name: String, pub file: String, pub what: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")] pub member: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub kind: Option<String>,
    pub change: &'static str, pub breaking: bool,
    #[serde(skip_serializing_if = "Option::is_none")] pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub signature_before: Option<String>,
    pub symbol: Option<String>,
}

fn is_api_vis(v: &str) -> bool { v == "public" || v == "protected" }
/// Visible from other modules only if the class and every enclosing class are public.
fn class_is_api(decls: &IndexMap<String, Declared>, c: Option<&Declared>) -> bool {
    let Some(c) = c else { return false };
    if c.class.kind == "file" { return true; }
    if !is_api_vis(&c.class.visibility) { return false; }
    let parts: Vec<&str> = c.class.name.split('.').collect();
    (1..parts.len()).rev().all(|i| decls.get(&parts[..i].join(".")).is_none_or(|p| is_api_vis(&p.class.visibility)))
}
fn symbol_of(c: &Declared, m: Option<&Member>) -> Option<String> {
    if c.class.kind == "file" { m.map(|m| m.name.rsplit('.').next().unwrap().to_string()) } else { c.class.name.split('.').next().map(String::from) }
}

/// Changes to what other modules can see. Bodies don't count.
fn api_changes(da: &IndexMap<String, Declared>, db: &IndexMap<String, Declared>, classes: &mut [ReviewClass]) -> Vec<ApiItem> {
    let mut items = vec![];
    for cls in classes.iter_mut() {
        let (ca, cb) = (da.get(&cls.key), db.get(&cls.key));
        let (api_a, api_b) = (class_is_api(da, ca), class_is_api(db, cb));
        let cls_name = if cls.kind == "file" { cls.file.rsplit('/').next().unwrap().to_string() } else { cls.name.clone() };
        let item = |what, change, breaking| ApiItem { cls: cls.key.clone(), cls_name: cls_name.clone(), file: cls.file.clone(), what, member: None, kind: None, change, breaking, signature: None, signature_before: None, symbol: None };
        if cls.kind != "file" {
            match (ca, cb) {
                (None, Some(cb)) if api_b => { items.push(ApiItem { signature: Some(cb.class.signature.clone()), symbol: symbol_of(cb, None), ..item("class", "added", false) }); continue; }
                (Some(ca), None) if api_a => { items.push(ApiItem { signature_before: Some(ca.class.signature.clone()), symbol: symbol_of(ca, None), ..item("class", "removed", true) }); continue; }
                (Some(ca), Some(cb)) if (api_a || api_b) && (ca.class.signature != cb.class.signature || api_a != api_b) => {
                    let change = if api_a && api_b { "changed" } else if api_b { "published" } else { "hidden" };
                    items.push(ApiItem { signature: Some(cb.class.signature.clone()), signature_before: Some(ca.class.signature.clone()), symbol: symbol_of(cb, None), ..item("class", change, api_a) });
                }
                _ => {}
            }
            if ca.is_none() || cb.is_none() { continue; }
        }
        let empty: &[Member] = &[];
        let ma = key_members(ca.map(|c| c.class.members.as_slice()).unwrap_or(empty));
        let mb = key_members(cb.map(|c| c.class.members.as_slice()).unwrap_or(empty));
        for m in cls.members.iter_mut() {
            if m.status == "body" { m.api = Some(None); continue; }
            if m.status == "unchanged" { continue; }
            let (o, nm) = (ma.get(&m.key).copied(), mb.get(&m.key).copied());
            let visible = |api: bool, x: Option<&Member>| api && x.is_some_and(|x| x.kind != "init" && is_api_vis(&x.visibility));
            let (in_a, in_b) = (visible(api_a, o), visible(api_b, nm));
            if !in_a && !in_b { continue; }
            let change = if o.is_none() { "added" } else if nm.is_none() { "removed" } else if in_a && in_b { "changed" } else if in_b { "published" } else { "hidden" };
            let breaking = matches!(change, "removed" | "changed" | "hidden");
            m.api = Some(Some(if breaking { "breaking" } else { "additive" }));
            let mut it = ApiItem { signature: nm.map(|x| x.signature.clone()), signature_before: o.map(|x| x.signature.clone()), symbol: symbol_of(cb.or(ca).unwrap(), nm.or(o)), ..item("member", change, breaking) };
            it.member = Some(m.name.clone());
            it.kind = Some(m.kind.clone());
            items.push(it);
        }
    }
    items.sort_by(|x, y| y.breaking.cmp(&x.breaking).then_with(|| loc_cmp(&x.cls_name, &y.cls_name)));
    items
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewFile {
    pub file: String, pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")] pub added: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")] pub removed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")] pub moved_to: Option<String>,
}
#[derive(Default, Serialize)]
pub struct Counts { pub added: usize, pub removed: usize, pub modified: usize }
#[derive(Serialize)]
pub struct Review { pub files: Vec<ReviewFile>, pub classes: Vec<ReviewClass>, pub counts: Counts, pub api: Vec<ApiItem> }

fn with_build(n: Option<&Node>) -> Vec<String> {
    let Some(n) = n else { return vec![] };
    let mut f = n.files.clone();
    if let Some(Some(b)) = &n.build_file { f.push(b.clone()); }
    f
}

fn review_node(a: &Graph, b: &Graph, na: Option<&Node>, nb: Option<&Node>) -> Option<Review> {
    let (all_a, all_b) = (with_build(na), with_build(nb));
    let (set_a, set_b): (HashSet<&String>, HashSet<&String>) = (all_a.iter().collect(), all_b.iter().collect());
    let changed: IndexSet<&String> = all_a.iter().chain(&all_b).filter(|f| !matches!((na.and_then(|n| n.hashes.get(*f)), nb.and_then(|n| n.hashes.get(*f))), (Some(x), Some(y)) if x == y)).collect();
    if changed.is_empty() { return None; }
    let files = changed.iter().map(|f| ReviewFile { file: (*f).clone(), status: if !set_a.contains(*f) { "added" } else if !set_b.contains(*f) { "removed" } else { "modified" }, added: None, removed: None, moved_to: None }).collect();
    // Compare every declaration of the module (a moved class is matched by name), report touched ones.
    let empty: &[String] = &[];
    let da = decls_of(a, na.map(|n| n.files.as_slice()).unwrap_or(empty));
    let db = decls_of(b, nb.map(|n| n.files.as_slice()).unwrap_or(empty));
    let mut classes = vec![];
    let mut counts = Counts::default();
    let keys: IndexSet<&String> = da.keys().chain(db.keys()).collect();
    for key in keys {
        let (ca, cb) = (da.get(key), db.get(key));
        let c = cb.or(ca).unwrap();
        if !changed.contains(&c.file) && !ca.is_some_and(|x| changed.contains(&x.file)) { continue; }
        let members = diff_members(ca.map(|c| c.class.members.as_slice()).unwrap_or(&[]), cb.map(|c| c.class.members.as_slice()).unwrap_or(&[]));
        let status = if ca.is_none() { "added" } else if cb.is_none() { "removed" }
            else if ca.unwrap().class.signature != cb.unwrap().class.signature || members.iter().any(|m| m.status != "unchanged") { "changed" } else { continue };
        for m in &members { match m.status { "added" => counts.added += 1, "removed" => counts.removed += 1, "unchanged" => {} _ => counts.modified += 1 } }
        let signature_before = match (ca, cb) { (Some(x), Some(y)) if x.class.signature != y.class.signature => Some(x.class.signature.clone()), _ => None };
        classes.push(ReviewClass { key: c.key.clone(), name: c.class.name.clone(), kind: c.class.kind.clone(), file: c.file.clone(), line: c.class.line, status, signature: c.class.signature.clone(), members, signature_before, api: None });
    }
    let order = |s: &str| match s { "changed" => 0, "added" => 1, _ => 2 };
    classes.sort_by(|x, y| order(x.status).cmp(&order(y.status)).then_with(|| loc_cmp(&x.name, &y.name)));
    let api = api_changes(&da, &db, &mut classes);
    for c in &mut classes {
        let mine: Vec<&ApiItem> = api.iter().filter(|i| i.cls == c.key).collect();
        if !mine.is_empty() { c.api = Some(if mine.iter().any(|i| i.breaking) { "breaking" } else { "additive" }); }
    }
    Some(Review { files, classes, counts, api })
}

#[derive(Serialize)]
pub struct OutlineMember { pub name: String, pub kind: String, pub status: &'static str }
#[derive(Serialize)]
pub struct Outline { pub key: String, pub name: String, pub kind: String, pub file: String, pub line: usize, pub status: &'static str, pub members: Vec<OutlineMember> }

/// Every class and member of a module, for the component view.
fn outline_node(a: &Graph, b: &Graph, na: Option<&Node>, nb: Option<&Node>, review: Option<&Review>) -> Vec<Outline> {
    let (src, node) = match nb { Some(n) => (b, n), None => (a, na.unwrap()) };
    let mut decls: Vec<Declared> = decls_of(src, &node.files).into_values().collect();
    decls.sort_by(|x, y| loc_cmp(&x.file, &y.file).then(x.class.line.cmp(&y.class.line)));
    let rc: IndexMap<&str, &ReviewClass> = review.map(|r| r.classes.iter().map(|c| (c.key.as_str(), c)).collect()).unwrap_or_default();
    let default = if nb.is_some() { "unchanged" } else { "removed" };
    let mut out: Vec<Outline> = decls.into_iter().map(|c| {
        let r = rc.get(c.key.as_str());
        let rm: Option<HashMap<(&str, &str), &'static str>> = r.map(|r| r.members.iter().map(|m| ((m.name.as_str(), m.kind.as_str()), m.status)).collect());
        let mut members: Vec<OutlineMember> = c.class.members.iter().map(|m| OutlineMember { name: m.name.clone(), kind: m.kind.clone(), status: match &rm { Some(rm) => rm.get(&(m.name.as_str(), m.kind.as_str())).copied().unwrap_or("unchanged"), None => default } }).collect();
        if let Some(r) = r { members.extend(r.members.iter().filter(|m| m.status == "removed").map(|m| OutlineMember { name: m.name.clone(), kind: m.kind.clone(), status: "removed" })); }
        Outline { key: c.key, name: c.class.name, kind: c.class.kind, file: c.file, line: c.class.line, status: r.map(|r| r.status).unwrap_or(default), members }
    }).collect();
    for r in rc.values() {
        if r.status == "removed" && !out.iter().any(|o| o.key == r.key) {
            out.push(Outline { key: r.key.clone(), name: r.name.clone(), kind: r.kind.clone(), file: r.file.clone(), line: r.line, status: "removed", members: r.members.iter().map(|m| OutlineMember { name: m.name.clone(), kind: m.kind.clone(), status: "removed" }).collect() });
        }
    }
    out
}

#[derive(Serialize)]
pub struct ApiImpact { pub breaking: usize, pub additive: usize, pub dependents: Vec<String>, pub transitive: Vec<String>, pub users: IndexMap<String, Vec<String>>, pub leaf: bool }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeDiff {
    pub id: String, pub layer: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub gradle_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub build_file: Option<Option<String>>,
    pub status: &'static str, pub files: Vec<String>, pub loc: usize, pub loc_before: usize,
    pub files_added: Vec<String>, pub files_removed: Vec<String>, pub files_modified: Vec<String>,
    pub review: Option<Review>, pub outline: Vec<Outline>,
    #[serde(skip_serializing_if = "Option::is_none")] pub api: Option<ApiImpact>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EdgeDiff {
    pub id: String, pub from: String, pub to: String, pub status: &'static str, pub weight: usize, pub weight_before: usize, pub refs: Vec<Ref>,
    #[serde(skip_serializing_if = "Option::is_none")] pub gradle: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")] pub gradle_before: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")] pub configs: Option<Vec<String>>,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats { pub nodes_added: usize, pub nodes_removed: usize, pub nodes_changed: usize, pub files_modified: usize, pub edges_added: usize, pub edges_removed: usize, pub new_violations: usize, pub api_modules: usize, pub api_breaking_modules: usize }

pub struct GraphDiff { pub nodes: IndexMap<String, NodeDiff>, pub edges: IndexMap<String, EdgeDiff>, pub violations: Vec<Violation>, pub stats: Stats }

pub fn diff_graphs(a: &Graph, b: &Graph, rules: &serde_json::Value) -> GraphDiff {
    let mut nodes = IndexMap::new();
    let ids: IndexSet<&String> = a.nodes.keys().chain(b.nodes.keys()).collect();
    for id in ids {
        let (na, nb) = (a.nodes.get(id), b.nodes.get(id));
        let base = nb.or(na).unwrap();
        let (mut added, mut removed, mut modified) = (vec![], vec![], vec![]);
        let status = match (na, nb) {
            (None, _) => { added = base.files.clone(); "added" }
            (_, None) => { removed = base.files.clone(); "removed" }
            (Some(na), Some(nb)) => {
                let (fa, fb): (HashSet<&String>, HashSet<&String>) = (na.files.iter().collect(), nb.files.iter().collect());
                added = nb.files.iter().filter(|f| !fa.contains(f)).cloned().collect();
                removed = na.files.iter().filter(|f| !fb.contains(f)).cloned().collect();
                modified = nb.files.iter().filter(|f| na.hashes.get(*f).is_some_and(|h| Some(h) != nb.hashes.get(*f))).cloned().collect();
                if !added.is_empty() || !removed.is_empty() || with_build(Some(nb)).iter().any(|f| na.hashes.get(f) != nb.hashes.get(f)) { "changed" } else { "unchanged" }
            }
        };
        let review = review_node(a, b, na, nb);
        let outline = outline_node(a, b, na, nb, review.as_ref());
        nodes.insert(id.clone(), NodeDiff { id: id.clone(), layer: base.layer.clone(), label: base.label.clone(), gradle_path: base.gradle_path.clone(), build_file: base.build_file.clone(), status, files: base.files.clone(), loc: nb.map_or(0, |n| n.loc), loc_before: na.map_or(0, |n| n.loc), files_added: added, files_removed: removed, files_modified: modified, review, outline, api: None });
    }
    let mut edges = IndexMap::new();
    let eids: IndexSet<&String> = a.edges.keys().chain(b.edges.keys()).collect();
    for id in eids {
        let (ea, eb) = (a.edges.get(id), b.edges.get(id));
        let base = eb.or(ea).unwrap();
        let gradle = b.mode == "gradle";
        edges.insert(id.clone(), EdgeDiff { id: id.clone(), from: base.from.clone(), to: base.to.clone(), status: if ea.is_none() { "added" } else if eb.is_none() { "removed" } else { "unchanged" }, weight: eb.map_or(0, |e| e.weight), weight_before: ea.map_or(0, |e| e.weight), refs: base.refs.clone(), gradle: gradle.then(|| eb.is_some_and(|e| e.gradle)), gradle_before: gradle.then(|| ea.is_some_and(|e| e.gradle)), configs: (gradle && !base.configs.is_empty()).then(|| base.configs.clone()) });
    }
    let old: HashSet<String> = check_rules(a, rules).into_iter().map(|v| v.edge).collect();
    let mut violations: Vec<Violation> = check_rules(b, rules).into_iter().map(|mut v| { v.new = !old.contains(&v.edge); v }).collect();
    violations.extend(crate::cycles::cycle_violations(a, b));
    // Blast radius of public API changes.
    let mut rev: HashMap<&str, Vec<&str>> = HashMap::new();
    for e in b.edges.values() { rev.entry(&e.to).or_default().push(&e.from); }
    for n in nodes.values_mut() {
        let Some(review) = n.review.as_ref().filter(|r| !r.api.is_empty()) else { continue };
        let mut direct: Vec<&str> = rev.get(n.id.as_str()).cloned().unwrap_or_default();
        direct.sort(); direct.dedup();
        let mut seen: HashSet<&str> = direct.iter().copied().collect();
        let mut queue: VecDeque<&str> = direct.iter().copied().collect();
        while let Some(x) = queue.pop_front() {
            for &y in rev.get(x).map(|v| v.as_slice()).unwrap_or(&[]) { if y != n.id && seen.insert(y) { queue.push_back(y); } }
        }
        let symbols: HashSet<&str> = review.api.iter().filter_map(|i| i.symbol.as_deref()).collect();
        let mut users = IndexMap::new();
        for d in &direct {
            let key = format!("{d}->{}", n.id);
            let mut used: Vec<String> = [a.edges.get(&key), b.edges.get(&key)].into_iter().flatten().flat_map(|e| &e.refs).flat_map(|r| r.import.split('.')).filter(|s| symbols.contains(s)).map(String::from).collect();
            used.sort(); used.dedup();
            if !used.is_empty() { users.insert(d.to_string(), used); }
        }
        let mut transitive: Vec<String> = seen.iter().map(|s| s.to_string()).collect();
        transitive.sort();
        let breaking = review.api.iter().filter(|i| i.breaking).count();
        n.api = Some(ApiImpact { breaking, additive: review.api.len() - breaking, leaf: direct.is_empty(), dependents: direct.iter().map(|s| s.to_string()).collect(), transitive, users });
    }
    let ns = |s: &str| nodes.values().filter(|x: &&NodeDiff| x.status == s).count();
    let es = |s: &str| edges.values().filter(|x: &&EdgeDiff| x.status == s).count();
    let stats = Stats {
        nodes_added: ns("added"), nodes_removed: ns("removed"), nodes_changed: ns("changed"),
        files_modified: nodes.values().map(|x| x.files_modified.len()).sum(),
        edges_added: es("added"), edges_removed: es("removed"),
        new_violations: violations.iter().filter(|v| v.new).count(),
        api_modules: nodes.values().filter(|n| n.api.as_ref().is_some_and(|a| !a.leaf)).count(),
        api_breaking_modules: nodes.values().filter(|n| n.api.as_ref().is_some_and(|a| a.breaking > 0 && !a.leaf)).count(),
    };
    GraphDiff { nodes, edges, violations, stats }
}
