//! Gradle multi-module structure (port of src/gradle.js).
use indexmap::IndexSet;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const SETTINGS: [&str; 2] = ["settings.gradle.kts", "settings.gradle"];

fn re(s: &str) -> Regex { Regex::new(s).unwrap() }
static BLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"/\*[\s\S]*?\*/"));
static LINE: LazyLock<Regex> = LazyLock::new(|| re(r#"(?m)(^|[^:"'])//.*$"#));
static INCLUDE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)include\s*\(?([^\n)]*)\)?"));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| re(r#"["']([^"']+)["']"#));
static MODPATH: LazyLock<Regex> = LazyLock::new(|| re(r"^:[A-Za-z0-9_.:-]+$"));
static DIR: LazyLock<Regex> = LazyLock::new(|| re(r#"project\(\s*["'](:?[^"']+)["']\s*\)\.projectDir\s*=\s*(?:file|File)\(\s*(?:rootDir\s*,\s*)?["']([^"']+)["']\s*\)"#));
static CAMEL: LazyLock<Regex> = LazyLock::new(|| re(r"[-_]+([a-zA-Z0-9])"));
static TEST_CONFIG: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)test|benchmark"));
static DEPS: LazyLock<[(Regex, bool); 4]> = LazyLock::new(|| [
    (re(r#"([A-Za-z0-9_]+)\s*\(\s*project\(\s*(?:path\s*=\s*)?["'](:[^"']+)["']"#), false),
    (re(r#"([A-Za-z0-9_]+)\s+project\(\s*(?:path\s*:\s*)?["'](:[^"']+)["']"#), false),
    (re(r"([A-Za-z0-9_]+)\s*\(\s*projects\.([A-Za-z0-9_.]+)"), true),
    (re(r"([A-Za-z0-9_]+)\s+projects\.([A-Za-z0-9_.]+)"), true),
]);

fn strip_comments(t: &str) -> String { LINE.replace_all(&BLOCK.replace_all(t, ""), "${1}").into_owned() }
fn colon(p: &str) -> String { if p.starts_with(':') { p.into() } else { format!(":{p}") } }

pub struct Dep { pub to: String, pub config: String, pub test: bool }
pub struct Module { pub path: String, pub dir: String, pub build_file: Option<String>, pub build_text: Option<String>, pub deps: Vec<Dep> }

fn parse_settings(text: &str) -> Vec<(String, String)> {
    let t = strip_comments(text);
    let mut paths = IndexSet::new();
    for m in INCLUDE.captures_iter(&t) {
        let after = t.get(m.get(0).unwrap().start() + 7..).unwrap_or("");
        if after.trim_start().starts_with("Build") { continue; } // includeBuild
        for q in QUOTED.captures_iter(&m[1]) {
            let p = colon(&q[1]);
            if MODPATH.is_match(&p) { paths.insert(p); }
        }
    }
    let mut dirs = HashMap::new();
    for m in DIR.captures_iter(&t) {
        let d = m[2].strip_prefix("./").unwrap_or(&m[2]);
        dirs.insert(colon(&m[1]), d.strip_suffix('/').unwrap_or(d).to_string());
    }
    paths.into_iter().map(|p| { let d = dirs.get(&p).cloned().unwrap_or_else(|| p[1..].replace(':', "/")); (p, d) }).collect()
}

fn accessor_of(p: &str) -> String {
    p[1..].split(':').map(|s| CAMEL.replace_all(s, |c: &regex::Captures| c[1].to_uppercase()).into_owned()).collect::<Vec<_>>().join(".")
}

fn parse_build_deps(text: &str, by_accessor: &HashMap<String, String>, known: &HashSet<String>) -> Vec<Dep> {
    let t = strip_comments(text);
    let mut out = vec![];
    for (r, accessor) in DEPS.iter() {
        for m in r.captures_iter(&t) {
            let to = if *accessor { by_accessor.get(&m[2]).cloned() } else { Some(m[2].to_string()) };
            if let Some(to) = to.filter(|x| known.contains(x)) {
                out.push(Dep { to, config: m[1].to_string(), test: TEST_CONFIG.is_match(&m[1]) });
            }
        }
    }
    out
}

/// None unless the settings declare at least two modules.
pub fn read_gradle_project(read: &dyn Fn(&str) -> Option<String>, all: &[String]) -> Option<Vec<Module>> {
    let paths: HashSet<&str> = all.iter().map(|s| s.as_str()).collect();
    let settings = SETTINGS.iter().find(|s| paths.contains(**s))?;
    let found = parse_settings(&read(settings).unwrap_or_default());
    if found.len() < 2 { return None; }
    let known: HashSet<String> = found.iter().map(|(p, _)| p.clone()).collect();
    let by_accessor: HashMap<String, String> = found.iter().map(|(p, _)| (accessor_of(p), p.clone())).collect();
    Some(found.into_iter().map(|(path, dir)| {
        let build_file = [format!("{dir}/build.gradle.kts"), format!("{dir}/build.gradle")].into_iter().find(|f| paths.contains(f.as_str()));
        let build_text = build_file.as_deref().and_then(read);
        let deps = build_text.as_deref().map(|t| parse_build_deps(t, &by_accessor, &known).into_iter().filter(|d| d.to != path).collect()).unwrap_or_default();
        Module { path, dir, build_file, build_text, deps }
    }).collect())
}

/// Longest directory first, so ':feature:foo:impl' wins over ':feature:foo'.
pub fn module_of<'a>(mods: &'a [Module], file: &str) -> Option<&'a str> {
    mods.iter().filter(|m| file.strip_prefix(m.dir.as_str()).is_some_and(|r| r.starts_with('/')))
        .fold(None::<&Module>, |best, m| match best { Some(b) if b.dir.len() >= m.dir.len() => Some(b), _ => Some(m) })
        .map(|m| m.path.as_str())
}
