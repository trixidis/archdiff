//! Sorts the files of a diff by how much attention they need (port of src/triage.js).
//!   read        something here can hurt
//!   skim        a glance is enough
//!   mechanical  PROVEN not to change behaviour (never a default, never self-declared by the PR)
use crate::git::{Change, Hunk};
use crate::graph::{glob_to_re, is_test_path, loc_cmp, GraphDiff};
use crate::lexer::{analyze, compact, same_tokens, Analysis, Decl, Kind, Tok};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const LEVELS: [&str; 3] = ["read", "skim", "mechanical"];
const STAGES: [&str; 8] = ["config", "contract", "logic", "data", "wiring", "ui", "test", "other"];
const MANY_USERS: usize = 10;
const SOME_USERS: usize = 3;
const BIG_CHANGE: usize = 300;
const STRONG: &str = "strong";
const WEAK: &str = "weak";
const INFO: &str = "info";

fn re(s: &str) -> Regex { Regex::new(s).unwrap() }
fn plural(n: usize, one: &str, many: &str) -> String { format!("{n} {}", if n > 1 { many } else { one }) }
fn name_list(xs: &[&str]) -> String {
    let shown = xs.iter().take(3).map(|x| format!("`{x}`")).collect::<Vec<_>>().join(", ");
    if xs.len() > 3 { format!("{shown} et {} de plus", xs.len() - 3) } else { shown }
}

// ---------- files that are not Kotlin sources ----------
// (pattern, level, stage, text). First match wins.
static FILE_KINDS: LazyLock<Vec<(Regex, &str, &str, &str)>> = LazyLock::new(|| vec![
    (re(r"(^|/)\.archdiff/rules\.json$"), STRONG, "config", "Règles d'architecture et de tri"),
    (re(r"(^|/)\.archdiff/"), INFO, "other", "État d'archdiff (commentaires, positions)"),
    (re(r"(^|/)(\.github/(workflows|actions)/|\.gitlab-ci|\.circleci/|Jenkinsfile|Dockerfile|docker-compose|fastlane/|bitrise\.yml)"), STRONG, "config", "Intégration continue ou livraison"),
    (re(r"(^|/)gradle-wrapper\.(jar|properties)$|(^|/)gradlew(\.bat)?$"), STRONG, "config", "Wrapper Gradle : exécuté sur chaque machine"),
    (re(r"(?i)\.(jar|aar|so|dylib|dll|exe|class|dex|apk|wasm)$"), STRONG, "config", "Binaire exécutable, illisible en review"),
    (re(r"(?i)\.(jks|keystore|p12|pem|key|mobileprovision)$|(^|/)\.env(\.|$)|(^|/)(google-services\.json|GoogleService-Info\.plist)$"), STRONG, "config", "Clés ou secrets"),
    (re(r"(^|/)(AndroidManifest\.xml|network_security_config\.xml|Info\.plist)$|\.entitlements$"), STRONG, "config", "Permissions et surface exposée de l'appli"),
    (re(r"(?i)\.sql$|\.sqm$|\.sq$|(^|/)migrations?/|(^|/)schemas/.*\.json$"), STRONG, "data", "Schéma ou migration de base de données"),
    (re(r"(?i)(^|/)(CLAUDE|AGENTS|GEMINI)\.md$|(^|/)\.(claude|cursor|codex)/|(^|/)\.cursorrules$"), INFO, "config", "Instructions données aux agents"),
    (re(r"(^|/)(gradle\.lockfile|.*\.lockfile|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Podfile\.lock|Package\.resolved|verification-metadata\.xml)$"), INFO, "config", "Versions verrouillées"),
    (re(r"\.gradle(\.kts)?$|\.versions\.toml$|(^|/)(gradle|local)\.properties$|(^|/)(buildSrc|build-logic)/"), INFO, "config", "Configuration de build"),
    (re(r"(^|/)(proguard|consumer-rules)[^/]*$|\.pro$"), INFO, "config", "Règles R8 / ProGuard"),
    (re(r"(?i)(^|/)res/|(^|/)composeResources/|\.(png|jpe?g|webp|svg|gif|ttf|otf|mp3|mp4|xcassets)$"), INFO, "ui", "Ressource"),
    (re(r"(?i)\.(java|swift|m|mm|c|cc|cpp|h|hpp|rs|go|py|rb|js|jsx|ts|tsx|php|cs|scala|groovy|dart|sh|bash|zsh|ps1|bat)$"), STRONG, "logic", "Code dans un langage qu'archdiff n'analyse pas"),
]);
static DOC_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.(md|markdown|adoc|rst)$|(^|/)(LICENSE|CHANGELOG|AUTHORS|NOTICE)(\.txt)?$"));

// ---------- what a changed line can reveal ----------
#[derive(Clone, Copy)]
enum Side { Add, Del, Any }
// The two patterns with a look-ahead in the original are written out: `"http://` then a local host
// is excluded below, and a secret may not start with `$`.
static PATTERNS: LazyLock<Vec<(Side, &str, &str, Regex, &str)>> = LazyLock::new(|| {
    use Side::*;
    vec![
        (Add, STRONG, "coroutine", re(r"(?-u:\b)GlobalScope(?-u:\b)|(?-u:\b)runBlocking(?-u:\b)"), "Coroutine bloquante ou hors de tout cycle de vie"),
        (Add, STRONG, "data-loss", re(r"(?-u:\b)fallbackToDestructiveMigration[A-Za-z0-9_]*"), "Migration destructive : perte de données possible"),
        (Add, STRONG, "data-loss", re(r"(?i)(?-u:\b)(DROP\s+(TABLE|COLUMN|INDEX)|TRUNCATE\s|DELETE\s+FROM|ALTER\s+TABLE)(?-u:\b)"), "SQL qui modifie ou supprime des données"),
        (Add, STRONG, "tls", re(r"(?-u:\b)(X509TrustManager|TrustManager|HostnameVerifier|hostnameVerifier|sslSocketFactory|onReceivedSslError)(?-u:\b)"), "Vérification TLS personnalisée"),
        (Add, STRONG, "webview", re(r"setJavaScriptEnabled|javaScriptEnabled=true|addJavascriptInterface|setAllowFileAccess|allowFileAccess=true"), "WebView ouverte à du JavaScript ou à des fichiers"),
        (Add, STRONG, "cleartext", re(r#""http://"#), "URL en clair (http)"),
        (Add, STRONG, "crypto", re(r"(?-u:\b)(MessageDigest|Cipher|SecretKeySpec|KeyGenParameterSpec|KeyGenerator|Mac)\.?(getInstance|\()|(?-u:\b)KeyStore(?-u:\b)"), "Cryptographie"),
        (Add, STRONG, "exec", re(r"(?-u:\b)Runtime\.getRuntime(?-u:\b)|(?-u:\b)ProcessBuilder(?-u:\b)|(?-u:\b)DexClassLoader(?-u:\b)"), "Exécution de commande ou chargement de code"),
        (Add, STRONG, "secret", re(r#"(?i)(?-u:\b)[A-Za-z0-9_]*(api_?key|secret|password|passwd|access_?token)[A-Za-z0-9_]*(:String)?="[^"\s$][^"\s]{7,}""#), "Secret possiblement écrit en dur"),
        (Add, STRONG, "unfinished", re(r"(?-u:\b)TODO\(|(?-u:\b)NotImplementedError(?-u:\b)"), "Code inachevé : plante à l'exécution"),
        (Add, WEAK, "non-null", re(r"!!"), "`!!` ajouté : plantage si null"),
        (Add, WEAK, "suppress", re(r"@(file:)?Suppress(Lint|Warnings)?(?-u:\b)"), "Avertissement masqué par `@Suppress`"),
        (Add, WEAK, "broad-catch", re(r"(?-u:\b)catch\([A-Za-z0-9_]+:(Exception|Throwable)\)|(?-u:\b)runCatching(?-u:\b)"), "Exception attrapée très largement"),
        (Any, WEAK, "concurrency", re(r"(?-u:\b)(Mutex|Semaphore|synchronized|Volatile|Atomic[A-Za-z0-9_]+|withContext|Dispatchers|async|launch|flowOn|shareIn|stateIn)(?-u:\b)"), "Concurrence modifiée"),
        (Del, STRONG, "guard-removed", re(r"(?-u:\b)(require|requireNotNull|check|checkNotNull|assert|error|ensureActive)\(|(?-u:\b)throw(?-u:\b)"), "Garde-fou retiré"),
    ]
});
const LOCAL_HOSTS: [&str; 5] = ["localhost", "127.0.0.1", "10.0.2.2", "schemas.", "www.w3.org"];
fn count(code: &str, r: &Regex, s: &str) -> usize {
    r.find_iter(s).filter(|m| code != "cleartext" || !LOCAL_HOSTS.iter().any(|h| s[m.end()..].starts_with(h))).count()
}

const CONTROL: [&str; 16] = ["if", "when", "while", "for", "else", "&&", "||", "<=", ">=", "==", "!=", "===", "!==", "?:", "!", "!!="];
// `a < b` has a space before the operator, `List<Int>` does not.
fn is_control(l: &Code) -> bool {
    l.toks.iter().enumerate().any(|(i, t)| t.t != Kind::Str && (CONTROL[..15].contains(&t.v.as_str())
        || (t.t == Kind::Op && (t.is("<") || t.is(">")) && t.ws && !(i > 0 && ["fun", "val", "var"].contains(&l.toks[i - 1].v.as_str())))))
}
static ASSERT_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^(assert[A-Za-z0-9_]*|should[A-Za-z0-9_]*|verify[A-Za-z0-9_]*|coVerify[A-Za-z0-9_]*|expect[A-Za-z0-9_]*|fail)$"));
static PERSISTED_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^(Entity|Serializable|SerialName|JsonClass|Json|Parcelize|ColumnInfo|Database|Dao|SerializedName)$"));
static NETWORK_RE: LazyLock<Regex> = LazyLock::new(|| re(r"@(GET|POST|PUT|PATCH|DELETE|HTTP|Header|Headers|Query|Path)(?-u:\b)"));
static DOMAIN_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^(domain|usecases?|business|interactors?)$"));
const SENSITIVE: [&str; 19] = ["auth", "oauth", "login", "signin", "security", "crypto", "payment", "payments", "billing", "checkout", "permission", "permissions", "secret", "secrets", "credential", "credentials", "password", "wallet", "biometric"];
// Trojan source: characters that make code read differently from what the compiler sees.
static INVISIBLE_RE: LazyLock<Regex> = LazyLock::new(|| re("[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2069}]"));
static GENERATED_RE: LazyLock<Regex> = LazyLock::new(|| re(r"@generated(?-u:\b)|DO NOT (EDIT|MODIFY)|[Aa]uto-?generated"));
static DEP_RE: LazyLock<fancy_regex::Regex> = LazyLock::new(|| fancy_regex::Regex::new(r#"(?<![A-Za-z0-9_])([A-Za-z0-9_]*[iI]mplementation|api|[A-Za-z0-9_]*[Aa]pi|kapt|ksp|compileOnly|runtimeOnly|classpath)(?![A-Za-z0-9_])\s*[( ]\s*(?!project(?![A-Za-z0-9_])|projects\.)["'(A-Za-z0-9_]|^\s*[A-Za-z0-9_-]+\s*=\s*(\{.*(?<![A-Za-z0-9_])(module|group)\s*=|"[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+(:[^"]*)?")|(?<![A-Za-z0-9_])maven(?![A-Za-z0-9_])\s*[({]|(?<![A-Za-z0-9_])id\s*\(?\s*["'][^"']+["']\)?\s*version"#).unwrap());
static BUILD_FILE: LazyLock<Regex> = LazyLock::new(|| re(r"\.gradle(\.kts)?$|\.toml$"));
static COMMENT_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^(//|#)"));

/// File name and directories, camelCase split, without the extension.
fn words(p: &str) -> HashSet<String> {
    let stem = match p.rfind('.') { Some(i) if !p[i..].contains('/') => &p[..i], _ => p };
    let mut out = HashSet::new();
    for part in stem.split(['/', '.', '_', '-']) {
        let mut cur = String::new();
        let mut prev = ' ';
        for c in part.chars() {
            if c.is_ascii_uppercase() && (prev.is_ascii_lowercase() || prev.is_ascii_digit()) { out.insert(std::mem::take(&mut cur).to_lowercase()); }
            cur.push(c);
            prev = c;
        }
        out.insert(cur.to_lowercase());
    }
    out
}

// ---------- repository index ----------
struct RepoSide<'a> {
    files: IndexMap<&'a str, &'a Analysis>,
    tops: HashMap<String, IndexSet<&'a str>>,
    names: HashSet<&'a str>,
}
fn qualified(pkg: &str, name: &str) -> String { if pkg.is_empty() { name.into() } else { format!("{pkg}.{name}") } }
fn build_side<'a>(sources: &'a [(String, String)], memo: &'a HashMap<&'a str, Analysis>) -> RepoSide<'a> {
    let (mut files, mut tops, mut names) = (IndexMap::new(), HashMap::<String, IndexSet<&str>>::new(), HashSet::new());
    for (file, src) in sources {
        let a = &memo[src.as_str()];
        files.insert(file.as_str(), a);
        for d in &a.decls {
            names.insert(d.name.as_str());
            if d.top { tops.entry(qualified(&a.pkg, &d.name)).or_default().insert(file.as_str()); }
        }
    }
    RepoSide { files, tops, names }
}

/// What a simple name points to in a file, as far as imports and the project can tell.
fn resolve_name(a: &Analysis, name: &str, side: &RepoSide) -> Option<String> {
    if let Some(x) = a.imports.get(name) { return Some(x.clone()); }
    let local = qualified(&a.pkg, name);
    if side.tops.contains_key(&local) { return Some(local); }
    a.wildcards.iter().map(|w| format!("{w}.{name}")).find(|x| side.tops.contains_key(x))
}

/// file -> files that use one of its top-level declarations
fn build_users<'a>(side: &RepoSide<'a>) -> HashMap<&'a str, IndexSet<&'a str>> {
    let mut users: HashMap<&str, IndexSet<&str>> = HashMap::new();
    for (&file, &a) in &side.files {
        let mut add = |fqn: &str| { for &f in side.tops.get(fqn).into_iter().flatten() { if f != file { users.entry(f).or_default().insert(file); } } };
        for fqn in a.imports.values() {
            let mut q = fqn.as_str();
            loop {
                if side.tops.contains_key(q) { add(q); break; }
                match q.rfind('.') { Some(i) => q = &q[..i], None => break }
            }
        }
        let own: HashSet<&str> = a.decls.iter().filter(|d| d.top).map(|d| d.name.as_str()).collect();
        for id in &a.ids {
            if !a.imports.contains_key(id) && !own.contains(id.as_str()) {
                if let Some(r) = resolve_name(a, id, side) { add(&r); }
            }
        }
    }
    users
}

// ---------- proofs that a Kotlin change is mechanical ----------

/// Name mapping that turns the body of a into the body of b, or None when there is none.
fn token_mapping(a: &Analysis, b: &Analysis, before: &RepoSide, after: &RepoSide) -> Option<IndexMap<String, String>> {
    if a.canon.len() != b.canon.len() { return None; }
    let (mut map, mut back) = (IndexMap::<String, String>::new(), HashMap::<&str, &str>::new());
    for (x, y) in a.canon.iter().zip(&b.canon) {
        if x.t != y.t { return None; }
        if x.v == y.v { if x.t == Kind::Id && map.contains_key(&x.v) { return None; } continue; }
        if x.t != Kind::Id { return None; }
        if map.get(&x.v).is_some_and(|v| v != &y.v) || back.get(y.v.as_str()).is_some_and(|v| *v != x.v) { return None; }
        if before.names.contains(y.v.as_str()) || after.names.contains(x.v.as_str()) || !before.names.contains(x.v.as_str()) || !after.names.contains(y.v.as_str()) { return None; }
        if a.ids.contains(&y.v) { return None; } // would capture a name already used in this file
        map.insert(x.v.clone(), y.v.clone());
        back.insert(&y.v, &x.v);
    }
    Some(map)
}

/// Declarations renamed across the whole diff: old name gone, new name fresh, one-to-one.
fn find_renames(pairs: &[(&Analysis, &Analysis)], before: &RepoSide, after: &RepoSide) -> HashMap<String, String> {
    let mut votes: HashMap<String, HashSet<String>> = HashMap::new();
    for (a, b) in pairs { for (o, n) in token_mapping(a, b, before, after).into_iter().flatten() { votes.entry(o).or_default().insert(n); } }
    let out: HashMap<String, String> = votes.into_iter().filter(|(_, ns)| ns.len() == 1).map(|(o, ns)| (o, ns.into_iter().next().unwrap())).collect();
    let mut taken: HashMap<&String, usize> = HashMap::new();
    for n in out.values() { *taken.entry(n).or_default() += 1; }
    out.iter().filter(|(_, n)| taken[n] == 1).map(|(o, n)| (o.clone(), n.clone())).collect()
}

struct Rebound { name: String, from: Option<String>, to: Option<String>, internal: bool }

/// Names that silently point to something else after the change.
fn rebound(a: &Analysis, b: &Analysis, mapping: Option<&IndexMap<String, String>>, before: &RepoSide, after: &RepoSide) -> Vec<Rebound> {
    let moved = |x: &str, y: &str| {
        let mut p: Vec<&str> = x.split('.').collect();
        let mut q: Vec<&str> = y.split('.').collect();
        while !p.is_empty() && !q.is_empty() {
            let (o, n) = (p.join("."), q.join("."));
            if before.tops.contains_key(&o) && !after.tops.contains_key(&o) && after.tops.contains_key(&n) && !before.tops.contains_key(&n) { return true; }
            if p.pop() != q.pop() { return false; }
        }
        false
    };
    let mut out = vec![];
    for id in &a.ids {
        let nid = mapping.and_then(|m| m.get(id)).unwrap_or(id);
        let (x, y) = (resolve_name(a, id, before), resolve_name(b, nid, after));
        if x == y || matches!((&x, &y), (Some(x), Some(y)) if moved(x, y)) { continue; }
        let internal = y.as_ref().is_some_and(|y| after.tops.contains_key(y)) || x.as_ref().is_some_and(|x| before.tops.contains_key(x));
        out.push(Rebound { name: nid.clone(), from: x, to: y, internal });
    }
    out
}

struct Ctx<'a> {
    before: RepoSide<'a>, after: RepoSide<'a>,
    violations: HashMap<String, Vec<(&'static str, String)>>,
    renames: HashMap<String, String>,
    project_packages: HashSet<&'a str>,
    users: HashMap<&'a str, IndexSet<&'a str>>,
    users_before: HashMap<&'a str, IndexSet<&'a str>>,
    changed_paths: HashSet<String>,
}

enum Proof { Rebound(Vec<Rebound>), Mechanical { group: String, code: &'static str, detail: Option<String> } }

fn prove_mechanical(c: &Change, a: Option<&Analysis>, b: Option<&Analysis>, ctx: &Ctx) -> Option<Proof> {
    let (a, b) = (a?, b?);
    if a.broken || b.broken { return None; }
    let old = c.old_path.as_deref().unwrap_or(&c.path);
    if is_test_path(old) != is_test_path(&c.path) { return None; }
    let mut mapping = None;
    if !same_tokens(&a.canon, &b.canon) {
        let m = token_mapping(a, b, &ctx.before, &ctx.after)?;
        if m.iter().any(|(o, n)| ctx.renames.get(o) != Some(n)) { return None; }
        // Renaming a persisted field changes the stored or exchanged format.
        if is_persisted(a) && a.decls.iter().any(|d| m.contains_key(&d.name)) { return None; }
        mapping = Some(m);
    }
    let re = rebound(a, b, mapping.as_ref(), &ctx.before, &ctx.after);
    if !re.is_empty() { return Some(Proof::Rebound(re)); }
    // A new wildcard can hide a name from another package, and we cannot see library contents.
    if b.wildcards.iter().any(|w| !a.wildcards.contains(w) && !ctx.project_packages.contains(w.as_str())) { return None; }
    let mech = |group: &str, code| Some(Proof::Mechanical { group: group.into(), code, detail: None });
    if let Some(m) = mapping.filter(|m| !m.is_empty()) {
        let shown = m.iter().take(2).map(|(x, y)| format!("`{x}` → `{y}`")).collect::<Vec<_>>().join(", ");
        return Some(Proof::Mechanical { group: format!("Renommage {shown}{}", if m.len() > 2 { "…" } else { "" }), code: "rename", detail: None });
    }
    if old != c.path { return Some(Proof::Mechanical { group: "Fichiers déplacés sans changement de code".into(), code: "move", detail: Some(format!("Déplacé depuis `{old}`")) }); }
    if a.pkg != b.pkg || a.imports.len() != b.imports.len() || a.imports.iter().any(|(k, v)| b.imports.get(k) != Some(v)) || a.wildcards != b.wildcards { return mech("Imports seulement", "imports"); }
    if !same_tokens(&a.comments, &b.comments) { return mech("Commentaires ou mise en forme seulement", "comments"); }
    mech("Mise en forme seulement", "format")
}

// ---------- Kotlin signals ----------
fn annotated(a: &Analysis, pred: impl Fn(&str) -> bool) -> bool {
    a.body.windows(2).any(|w| w[0].is("@") && pred(&w[1].v))
}
fn is_persisted(a: &Analysis) -> bool { a.body.windows(2).any(|w| w[0].is("@") && w[1].t == Kind::Id && PERSISTED_RE.is_match(&w[1].v)) }

struct Code<'a> { toks: Vec<&'a Tok>, text: String }

/// Changed lines of one side, comments and spacing removed; lines merely moved cancel out.
fn changed_code<'a>(hunks: &[Hunk], a: Option<&'a Analysis>, b: Option<&'a Analysis>) -> (Vec<Code<'a>>, Vec<Code<'a>>) {
    let pick = |an: Option<&'a Analysis>, old: bool| -> Vec<Code<'a>> {
        let Some(an) = an else { return vec![] };
        let set: HashSet<usize> = hunks.iter().flat_map(|h| &h.lines).filter(|l| l.t == if old { '-' } else { '+' }).filter_map(|l| if old { l.o } else { l.n }).collect();
        let mut by_line: IndexMap<usize, Vec<&Tok>> = IndexMap::new();
        for t in &an.body { if (t.line..=t.end_line).any(|l| set.contains(&l)) { by_line.entry(t.line).or_default().push(t); } }
        by_line.into_values().map(|toks| { let text = compact(toks.iter().copied()); Code { toks, text } }).collect()
    };
    let (del, add) = (pick(a, true), pick(b, false));
    let tally = |v: &[Code]| { let mut m: HashMap<String, usize> = HashMap::new(); for c in v { *m.entry(c.text.clone()).or_default() += 1; } m };
    let (mut left, mut right) = (tally(&del), tally(&add));
    let cancel = |m: &mut HashMap<String, usize>, c: &Code| match m.get_mut(&c.text) { Some(n) if *n > 0 => { *n -= 1; false } _ => true };
    let kept_add = add.into_iter().filter(|x| cancel(&mut left, x)).collect();
    let kept_del = del.into_iter().filter(|x| cancel(&mut right, x)).collect();
    (kept_add, kept_del)
}

fn empty_catches(a: Option<&Analysis>) -> usize {
    let Some(a) = a else { return 0 };
    let v = |i: usize| a.body.get(i).map(|t| t.v.as_str()).unwrap_or("");
    (0..a.body.len()).filter(|&i| {
        if v(i) != "catch" || v(i + 1) != "(" { return false; }
        let mut j = i + 1;
        while j < a.body.len() && v(j) != ")" { j += 1; }
        v(j + 1) == "{" && v(j + 2) == "}"
    }).count()
}

#[derive(Serialize, Clone)]
pub struct ApiEntry {
    pub path: String, pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] pub after: Option<String>,
}
#[derive(Serialize, Default, Clone)]
pub struct ApiDiff { pub changed: Vec<ApiEntry>, pub removed: Vec<ApiEntry>, pub added: Vec<ApiEntry> }

fn api_diff(a: Option<&Analysis>, b: Option<&Analysis>, after: &RepoSide) -> ApiDiff {
    fn group(an: Option<&Analysis>) -> IndexMap<&str, Vec<&Decl>> {
        let mut m: IndexMap<&str, Vec<&Decl>> = IndexMap::new();
        for d in an.map(|a| a.decls.as_slice()).unwrap_or(&[]) { if !d.is_private { m.entry(&d.path).or_default().push(d); } }
        m
    }
    let (x, y) = (group(a), group(b));
    let mut out = ApiDiff::default();
    let entry = |p: &str, d: &Decl, before: Option<String>, after: Option<String>| ApiEntry { path: p.into(), kind: d.kind.clone(), before, after };
    for (&p, ds) in &x {
        let Some(now) = y.get(p) else {
            // Moved to another file of the same package: still there for callers.
            if ds[0].top && after.tops.contains_key(&qualified(&a.unwrap().pkg, p)) { continue; }
            if !ds[0].top && !p.rfind('.').is_some_and(|i| y.contains_key(&p[..i])) { continue; } // reported with its owner
            out.removed.extend(ds.iter().map(|d| entry(p, d, Some(d.sig.clone()), None)));
            continue;
        };
        let gone: Vec<&&Decl> = ds.iter().filter(|d| !now.iter().any(|e| e.sig == d.sig)).collect();
        let fresh: Vec<&&Decl> = now.iter().filter(|e| !ds.iter().any(|d| d.sig == e.sig)).collect();
        for (i, d) in gone.iter().enumerate() {
            match fresh.get(i) {
                Some(f) => out.changed.push(entry(p, d, Some(d.sig.clone()), Some(f.sig.clone()))),
                None => out.removed.push(entry(p, d, Some(d.sig.clone()), None)),
            }
        }
        out.added.extend(fresh.iter().skip(gone.len()).map(|e| entry(p, e, None, Some(e.sig.clone()))));
    }
    for (&p, ds) in &y { if !x.contains_key(p) { out.added.extend(ds.iter().map(|d| entry(p, d, None, Some(d.sig.clone())))); } }
    out
}

fn kotlin_stage(file: &str, a: &Analysis) -> &'static str {
    let mut seg: Vec<String> = a.pkg.split('.').map(str::to_lowercase).collect();
    let dirs: Vec<&str> = file.split('/').collect();
    seg.extend(dirs[..dirs.len() - 1].iter().map(|s| s.to_lowercase()));
    let has = |xs: &[&str]| xs.iter().any(|x| seg.iter().any(|s| s == x));
    if is_test_path(file) { return "test"; }
    if has(&["di", "injection"]) || annotated(a, |n| n == "Module") || file.ends_with("Module.kt") { return "wiring"; }
    if annotated(a, |n| n == "Composable") || has(&["ui", "theme", "components", "screens", "widget"]) { return "ui"; }
    let logic = a.body.iter().any(|t| t.t == Kind::Id && matches!(t.v.as_str(), "if" | "when" | "for" | "while"));
    if !logic && (a.decls.iter().any(|d| d.kind == "interface") || has(&["model", "models", "entity", "api", "contract"])) { return "contract"; }
    if has(&["data", "network", "remote", "local", "database", "repository"]) { return "data"; }
    "logic"
}

#[derive(Serialize, Clone)]
pub struct Reason { pub level: &'static str, pub code: &'static str, pub text: String }
fn reason(level: &'static str, code: &'static str, text: impl Into<String>) -> Reason { Reason { level, code, text: text.into() } }

#[derive(Default)]
struct Verdict { reasons: Vec<Reason>, stage: &'static str, api: ApiDiff, used_by: Vec<String>, outside: usize, tests: Vec<String>, mechanical: bool }

fn kotlin_reasons(c: &Change, a: Option<&Analysis>, b: Option<&Analysis>, ctx: &Ctx) -> Verdict {
    let mut reasons: Vec<Reason> = vec![];
    let now = b.or(a).unwrap();
    let file = c.path.as_str();
    let stage = kotlin_stage(file, now);
    let api = api_diff(a, b, &ctx.after);
    let (plus, minus) = changed_code(&c.hunks, a, b);
    let text_of = |v: &[Code]| v.iter().map(|x| x.text.as_str()).collect::<Vec<_>>().join("\n");
    let (plus_text, minus_text) = (text_of(&plus), text_of(&minus));
    let users = if b.is_some() { ctx.users.get(file) } else { ctx.users_before.get(c.old_path.as_deref().unwrap_or("")) };
    let users: Vec<&str> = users.map(|u| u.iter().copied().collect()).unwrap_or_default();
    let mut used_by: Vec<&str> = users.iter().copied().filter(|f| !is_test_path(f)).collect();
    used_by.sort();
    let outside = used_by.iter().filter(|f| !ctx.changed_paths.contains(**f)).count();
    let mut tests: Vec<String> = users.iter().filter(|f| is_test_path(f) && ctx.changed_paths.contains(**f)).map(|s| s.to_string()).collect();
    tests.sort();
    let (is_new, is_gone) = (a.is_none(), b.is_none());

    if stage == "test" {
        let tally = |an: Option<&Analysis>| {
            let (mut n, mut t, mut off) = (0usize, 0usize, 0usize);
            let Some(an) = an else { return (n, t, off) };
            for (i, x) in an.body.iter().enumerate() {
                if x.t != Kind::Id { continue; }
                let at = i > 0 && an.body[i - 1].is("@");
                if at && x.is("Test") { t += 1; } else if at && (x.is("Ignore") || x.is("Disabled")) { off += 1; } else if ASSERT_RE.is_match(&x.v) { n += 1; }
            }
            (n, t, off)
        };
        let (x, y) = (tally(a), tally(b));
        if is_gone { reasons.push(reason(STRONG, "tests-weakened", format!("Fichier de tests supprimé ({})", plural(x.1, "test", "tests")))); }
        else {
            if y.2 > x.2 { reasons.push(reason(STRONG, "tests-weakened", "Test désactivé")); }
            if y.1 < x.1 { reasons.push(reason(STRONG, "tests-weakened", format!("{} en moins", plural(x.1 - y.1, "test", "tests")))); }
            else if y.0 < x.0 { reasons.push(reason(STRONG, "tests-weakened", format!("{} en moins", plural(x.0 - y.0, "assertion", "assertions")))); }
            // Same assertion, other literal: the expectation was adapted to the code.
            let shape = |l: &Code| l.toks.iter().map(|t| if t.t == Kind::Num || t.t == Kind::Str || t.is("true") || t.is("false") { "§" } else { &t.v }).collect::<Vec<_>>().join(" ");
            let asserts = |l: &Code| l.toks.iter().any(|t| t.t == Kind::Id && ASSERT_RE.is_match(&t.v));
            if minus.iter().any(|l| asserts(l) && plus.iter().any(|m| asserts(m) && shape(m) == shape(l))) { reasons.push(reason(STRONG, "expectation-changed", "Valeur attendue modifiée dans une assertion existante")); }
            if is_new { reasons.push(reason(INFO, "new-test", format!("Nouveau fichier de tests ({})", plural(y.1, "test", "tests")))); }
            else if reasons.is_empty() { reasons.push(reason(INFO, "test", "Tests complétés ou réorganisés")); }
        }
        return Verdict { reasons, stage, api, ..Default::default() };
    }

    let tail = match (file.rfind("/kotlin/"), file.rfind("/java/")) { (Some(k), j) if j.is_none_or(|j| k > j) => &file[k + 8..], (_, Some(j)) => &file[j + 6..], _ => file };
    let path_words = words(tail);
    let zone = SENSITIVE.iter().chain(["encryption"].iter()).find(|w| path_words.contains(**w));
    // A new type without any code (a model, a marker) has nothing to get wrong yet.
    let inert = is_new && !b.unwrap().decls.iter().any(|d| d.kind == "fun") && !plus.iter().any(is_control);
    let soft = if inert { WEAK } else { STRONG };
    if let Some(z) = zone { reasons.push(reason(soft, "sensitive", format!("Zone sensible ({z})"))); }
    if now.pkg.split('.').chain(file.split('/')).any(|s| DOMAIN_RE.is_match(s)) {
        reasons.push(reason(soft, "domain", if inert { "Nouveau modèle du domaine" } else if is_new { "Nouveau code dans le domaine métier" } else { "Logique métier" }));
    }
    static MIGRATION_DIR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(^|/)migrations?/"));
    static MIGRATION_CALL: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)Migration\("));
    if MIGRATION_DIR.is_match(file) || MIGRATION_CALL.is_match(&plus_text) { reasons.push(reason(STRONG, "migration", "Migration de base de données")); }

    let mut seen = HashSet::new();
    for (side, level, code, pattern, text) in PATTERNS.iter() {
        let (p, m) = (count(code, pattern, &plus_text), count(code, pattern, &minus_text));
        let hit = match side { Side::Add => p > m, Side::Del => m > p && !is_gone, Side::Any => p != m };
        if hit && seen.insert(*code) { reasons.push(reason(level, code, *text)); }
    }
    if empty_catches(b) > empty_catches(a) { reasons.push(reason(STRONG, "swallowed", "Exception avalée : `catch` vide")); }
    if NETWORK_RE.is_match(&format!("{plus_text}\n{minus_text}")) { reasons.push(reason(WEAK, "network-contract", "Contrat réseau modifié")); }

    if !is_new && !is_gone {
        let all: Vec<&ApiEntry> = api.changed.iter().chain(&api.removed).collect();
        if !all.is_empty() && is_persisted(now) { reasons.push(reason(STRONG, "persisted", "Format persisté ou échangé : les données existantes doivent rester lisibles")); }
        // Constructor changes ripple through DI and are caught by the compiler; a changed function is a changed promise.
        let hard: Vec<&&ApiEntry> = all.iter().filter(|d| d.kind != "class" && d.kind != "object").collect();
        if !all.is_empty() {
            let impact = if used_by.is_empty() { String::new() } else { format!(", {}{}", plural(used_by.len(), "fichier utilisateur", "fichiers utilisateurs"), if outside > 0 { format!(" dont {outside} hors du diff") } else { String::new() }) };
            let level = if !hard.is_empty() && !used_by.is_empty() && stage != "ui" && stage != "wiring" { STRONG } else { WEAK };
            let paths: IndexSet<&str> = if hard.is_empty() { all.iter().map(|d| d.path.as_str()).collect() } else { hard.iter().map(|d| d.path.as_str()).collect() };
            reasons.push(reason(level, "api", format!("Signature publique modifiée : {}{impact}", name_list(&paths.into_iter().collect::<Vec<_>>()))));
        } else if used_by.len() >= MANY_USERS { reasons.push(reason(STRONG, "many-users", format!("Très utilisé : {} fichiers en dépendent", used_by.len()))); }
        else if used_by.len() >= SOME_USERS { reasons.push(reason(WEAK, "some-users", format!("Utilisé par {} fichiers", used_by.len()))); }
    }
    let control = plus.iter().any(is_control) || (!is_new && minus.iter().any(is_control));
    let has_logic = matches!(stage, "logic" | "data" | "contract");
    if !is_gone {
        if control && !is_new { reasons.push(reason(WEAK, "control-flow", "Condition ou boucle modifiée")); }
        if !is_new && !control {
            let blank = |l: &Code| l.toks.iter().map(|t| if t.t == Kind::Num || t.is("true") || t.is("false") || matches!(t.v.chars().next(), Some('-' | '+' | '*' | '/' | '%') if t.v.len() == 1) { "§" } else { &t.v }).collect::<Vec<_>>().join(" ");
            if minus.iter().any(|l| plus.iter().any(|m| blank(m) == blank(l))) { reasons.push(reason(WEAK, "constant", "Constante ou opérateur modifié")); }
        }
        if has_logic && tests.is_empty() && (!plus.is_empty() || !minus.is_empty()) && (!is_new || control) { reasons.push(reason(WEAK, "untested", "Aucun test du diff ne l'exerce")); }
        if is_new {
            let branches = plus.iter().flat_map(|l| &l.toks).filter(|t| ["if", "when", "for", "while", "catch", "&&", "||", "?:"].contains(&t.v.as_str())).count();
            if branches >= 10 { reasons.push(reason(WEAK, "complex", format!("Beaucoup de logique ({branches} branchements)"))); }
        }
        if c.added + c.removed >= BIG_CHANGE { reasons.push(reason(WEAK, "big", format!("Gros changement ({} lignes)", c.added + c.removed))); }
    }
    for (level, text) in ctx.violations.get(file).into_iter().flatten() { reasons.push(reason(level, "violation", text.clone())); }

    if reasons.is_empty() {
        reasons.push(if is_gone { reason(INFO, "removed", "Fichier supprimé, sans utilisateur restant connu") }
            else if stage == "wiring" { reason(INFO, "wiring", "Câblage : injection de dépendances") }
            else if stage == "ui" { reason(INFO, "ui", if is_new { "Nouvel élément d'interface" } else { "Interface" }) }
            else if is_new { reason(INFO, "new", if used_by.is_empty() { "Nouveau et isolé".into() } else { format!("Nouveau, utilisé par {}", plural(used_by.len(), "fichier", "fichiers")) }) }
            else { reason(INFO, "local", "Changement local, sans condition ni signature publique modifiée") });
    }
    Verdict { reasons, stage, api, used_by: used_by.iter().map(|s| s.to_string()).collect(), outside, tests, mechanical: false }
}

// ---------- everything else ----------
fn other_reasons(c: &Change) -> Verdict {
    let f = c.path.as_str();
    let lines = |op: char| c.hunks.iter().flat_map(|h| &h.lines).filter(move |l| l.t == op).map(|l| l.s.trim()).filter(|s| !s.is_empty());
    let kind = FILE_KINDS.iter().find(|k| k.0.is_match(f) || c.old_path.as_deref().is_some_and(|o| k.0.is_match(o)));
    if kind.is_none() && DOC_RE.is_match(f) && c.old_path.as_deref().is_none_or(|o| DOC_RE.is_match(o)) {
        return Verdict { reasons: vec![reason(INFO, "docs", "Documentation")], stage: "other", mechanical: true, ..Default::default() };
    }
    let mut reasons = vec![match kind { Some(k) => reason(k.1, "file-kind", k.3), None => reason(INFO, "unknown", "Type de fichier non reconnu") }];
    if BUILD_FILE.is_match(f) {
        let old: HashSet<&str> = lines('-').collect();
        let fresh: Vec<&str> = lines('+').filter(|l| !old.contains(l) && !COMMENT_LINE.is_match(l) && DEP_RE.is_match(l).unwrap_or(true)).collect();
        if let Some(first) = fresh.first() {
            let more = if fresh.len() > 1 { format!(" et {} de plus", fresh.len() - 1) } else { String::new() };
            reasons.push(reason(STRONG, "dependency", format!("Dépendance ou dépôt externe ajouté ou modifié : `{}`{more}", first.chars().take(80).collect::<String>())));
        }
    }
    if c.hunks.is_empty() && !c.binary && c.status == 'M' { reasons.push(reason(WEAK, "mode", "Droits du fichier modifiés")); }
    Verdict { reasons, stage: kind.map_or("other", |k| k.2), ..Default::default() }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileTriage {
    pub path: String, pub old_path: Option<String>, pub status: char, pub level: &'static str, pub group: Option<String>, pub stage: &'static str,
    pub module: Option<String>, pub reasons: Vec<Reason>, pub added: usize, pub removed: usize, pub binary: bool,
    pub api: ApiDiff, pub used_by: Vec<String>, pub outside: usize, pub tests: Vec<String>, pub fingerprint: String, pub hunks: Vec<Hunk>,
    #[serde(skip_serializing_if = "std::ops::Not::not")] pub truncated: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")] pub code_omitted: bool,
}
#[derive(Serialize, Clone, Copy, Default)]
pub struct Tally { pub files: usize, pub lines: usize }
#[derive(Serialize)]
pub struct Summary { pub read: Tally, pub skim: Tally, pub mechanical: Tally, pub total: Tally }
#[derive(Serialize)]
pub struct Triage { pub summary: Summary, pub files: Vec<FileTriage> }

/// Git misses uncommitted moves and renames inside tiny files: pair files whose bodies are the
/// same, up to renamed declarations. Ambiguous matches are left alone.
fn pair_moves(changes: &mut Vec<Change>, before: &RepoSide, after: &RepoSide) {
    let usable = |a: &&&Analysis| !a.broken && a.canon.len() > 5;
    let gone: Vec<usize> = (0..changes.len()).filter(|&i| changes[i].status == 'D' && before.files.get(changes[i].path.as_str()).filter(usable).is_some()).collect();
    if gone.is_empty() { return; }
    let mut found = vec![];
    for (i, c) in changes.iter().enumerate() {
        if c.status != 'A' { continue; }
        let Some(b) = after.files.get(c.path.as_str()).filter(usable) else { continue };
        let same: Vec<usize> = gone.iter().copied().filter(|&d| token_mapping(before.files[changes[d].path.as_str()], b, before, after).is_some()).collect();
        if same.len() == 1 { found.push((same[0], i)); }
    }
    let mut merged = HashSet::new();
    for &(d, i) in &found {
        if found.iter().filter(|(x, _)| *x == d).count() > 1 { continue; }
        let (old_path, mut hunks, removed) = (changes[d].path.clone(), changes[d].hunks.clone(), changes[d].removed);
        let c = &mut changes[i];
        c.old_path = Some(old_path); c.status = 'R';
        hunks.append(&mut c.hunks);
        c.hunks = hunks; c.removed = removed;
        merged.insert(d);
    }
    let mut i = 0;
    changes.retain(|_| { i += 1; !merged.contains(&(i - 1)) });
}

pub struct Input<'a> {
    pub changes: Vec<Change>,
    pub before: &'a [(String, String)],
    pub after: &'a [(String, String)],
    pub diff: &'a GraphDiff,
    /// rules.triage
    pub config: &'a serde_json::Value,
    /// The config comes from the base revision.
    pub trusted: bool,
}

pub fn triage(mut o: Input) -> Triage {
    let mut memo: HashMap<&str, Analysis> = HashMap::new();
    for (_, src) in o.before.iter().chain(o.after) { memo.entry(src).or_insert_with(|| analyze(src)); }
    let before = build_side(o.before, &memo);
    let after = build_side(o.after, &memo);
    pair_moves(&mut o.changes, &before, &after);
    let pairs: Vec<(&Analysis, &Analysis)> = o.changes.iter().filter(|c| c.old_path.is_some() && c.status != 'D')
        .filter_map(|c| Some((*before.files.get(c.old_path.as_deref()?)?, *after.files.get(c.path.as_str())?)))
        .filter(|(a, b)| !a.broken && !b.broken).collect();

    let diff = o.diff;
    let mut violations: HashMap<String, Vec<(&'static str, String)>> = HashMap::new();
    let fresh: Vec<_> = diff.violations.iter().filter(|v| v.new).collect();
    let ruled: HashSet<&str> = fresh.iter().filter(|v| v.rule != "cycle").map(|v| v.edge.as_str()).collect();
    for v in &fresh {
        let ids = v.edges.clone().unwrap_or_else(|| vec![v.edge.clone()]);
        for id in &ids {
            let e = &diff.edges[id.as_str()];
            let cycle = v.rule == "cycle";
            // In a cycle only the new links are to blame.
            if cycle && e.status != "added" { continue; }
            // When a link of the cycle also breaks a rule, that link is the culprit.
            let level = if cycle && ids.iter().any(|x| ruled.contains(x.as_str())) && !ruled.contains(id.as_str()) { WEAK } else { STRONG };
            let text = if cycle { format!("{} : {}", if level == STRONG { "Crée un cycle" } else { "Fait partie d'un nouveau cycle" }, v.why) }
                else { format!("Règle violée : `{}` → `{}`{}", e.from, e.to, if v.why.is_empty() { String::new() } else { format!(". {}", v.why) }) };
            // Declared, maybe not imported yet.
            let build = (e.gradle == Some(true) && e.gradle_before != Some(true)).then(|| diff.nodes[e.from.as_str()].build_file.clone().flatten()).flatten();
            let files: IndexSet<String> = e.refs.iter().map(|r| r.file.clone()).chain(build).collect();
            for f in files {
                let list = violations.entry(f).or_default();
                if !list.iter().any(|x| x.1 == text) { list.push((level, text.clone())); }
            }
        }
    }
    let renames = find_renames(&pairs, &before, &after);
    let project_packages = after.files.values().map(|a| a.pkg.as_str()).collect();
    let (users, users_before) = (build_users(&after), build_users(&before));
    let changed_paths = o.changes.iter().flat_map(|c| [Some(c.path.clone()), c.old_path.clone()]).flatten().collect();
    let ctx = Ctx { before, after, violations, renames, project_packages, users, users_before, changed_paths };

    let mut module_of: HashMap<&str, &str> = HashMap::new();
    for n in diff.nodes.values() {
        let build = n.build_file.as_ref().and_then(|b| b.as_deref());
        for f in n.files.iter().chain(&n.files_removed).map(String::as_str).chain(build) { module_of.insert(f, &n.id); }
    }
    let globs = |k: &str| o.config[k].as_array().into_iter().flatten().filter_map(|v| v.as_str()).map(glob_to_re).collect::<Vec<_>>();
    let (forced, light, generated) = (globs("read"), globs("skim"), if o.trusted { globs("generated") } else { vec![] });
    let hit = |res: &[Regex], c: &Change| res.iter().any(|r| r.is_match(&c.path) && (c.status == 'D' || c.old_path.as_deref().is_none_or(|o| r.is_match(o))));

    let mut files: Vec<FileTriage> = o.changes.into_iter().map(|c| {
        let kt = c.path.ends_with(".kt") && !c.binary;
        let a = c.old_path.as_deref().and_then(|p| ctx.before.files.get(p).copied());
        let b = if c.status == 'D' { None } else { ctx.after.files.get(c.path.as_str()).copied() };
        let (mut group, mut level) = (None::<String>, None::<&'static str>);
        let mut r;
        if kt && (a.is_some() || b.is_some()) {
            let proof = (c.status != 'A' && c.status != 'D').then(|| prove_mechanical(&c, a, b, &ctx)).flatten();
            let empty = c.hunks.is_empty() && c.old_path.as_deref() == Some(c.path.as_str());
            match proof {
                Some(Proof::Mechanical { group: g, code, detail }) if !empty => {
                    r = Verdict { reasons: vec![reason(INFO, code, detail.unwrap_or_else(|| g.clone()))], stage: kotlin_stage(&c.path, b.unwrap()), ..Default::default() };
                    group = Some(g); level = Some("mechanical");
                }
                proof => {
                    r = kotlin_reasons(&c, a, b, &ctx);
                    if let Some(Proof::Rebound(list)) = proof {
                        let x = list.iter().find(|y| y.internal).unwrap_or(&list[0]);
                        let side = |s: &Option<String>| s.as_ref().map(|s| format!("`{s}`")).unwrap_or_else(|| "non importé".into());
                        r.reasons.insert(0, reason(if x.internal { STRONG } else { WEAK }, "rebound", format!("`{}` ne désigne plus la même chose : {} → {}", x.name, side(&x.from), side(&x.to))));
                    }
                    if a.is_some_and(|a| a.broken) || b.is_some_and(|b| b.broken) { r.reasons.insert(0, reason(STRONG, "unparsed", "Code qu'archdiff n'a pas su analyser")); }
                }
            }
        } else {
            r = other_reasons(&c);
            if r.mechanical { group = Some("Documentation".into()); level = Some("mechanical"); }
            else { r.reasons.extend(ctx.violations.get(&c.path).into_iter().flatten().map(|(l, t)| reason(l, "violation", t.clone()))); }
        }
        // Generated code: only what the base already declared as such.
        let was_generated = a.is_some_and(|a| c.status != 'A' && a.comments.iter().take(3).any(|t| GENERATED_RE.is_match(&t.v)) && a.comments[0].line <= 5);
        if hit(&generated, &c) { level = Some("mechanical"); group = Some("Code généré".into()); r.reasons = vec![reason(INFO, "generated", "Code généré (déclaré dans `rules.json`)")]; }
        else if was_generated && level != Some("mechanical") { r.reasons.push(reason(INFO, "generated", "Se dit généré : vérifie que c'est le générateur qui l'a modifié")); }
        // An import is enough to break the architecture, however harmless the rest is.
        if level == Some("mechanical") {
            if let Some(v) = ctx.violations.get(&c.path) {
                for (k, (l, t)) in v.iter().enumerate() { r.reasons.insert(k, reason(l, "violation", t.clone())); }
                level = None; group = None;
            }
        }
        // Overrides everything, comments and generated code included.
        if c.hunks.iter().flat_map(|h| &h.lines).any(|l| l.t == '+' && INVISIBLE_RE.is_match(&l.s)) { r.reasons.insert(0, reason(STRONG, "invisible", "Caractères invisibles : le code peut différer de ce que tu vois")); level = None; group = None; }
        if hit(&forced, &c) { r.reasons.insert(0, reason(STRONG, "config", "Toujours à lire (déclaré dans `rules.json`)")); level = None; group = None; }
        let level = level.unwrap_or_else(|| {
            let n = |l: &str| r.reasons.iter().filter(|x| x.level == l).count();
            if n(STRONG) > 0 || (n(WEAK) >= 2 && !hit(&light, &c)) { "read" } else { "skim" }
        });
        // What the change does comes before where it happens.
        r.reasons.sort_by_key(|x| (match x.level { STRONG => 0, WEAK => 2, _ => 4 }) + i32::from(["domain", "sensitive", "many-users", "some-users", "file-kind"].contains(&x.code)));
        FileTriage {
            old_path: c.old_path.clone().filter(|o| *o != c.path), status: c.status, level, group, stage: r.stage,
            module: module_of.get(c.path.as_str()).map(|s| s.to_string()), reasons: r.reasons, added: c.added, removed: c.removed, binary: c.binary,
            api: r.api, used_by: r.used_by, outside: r.outside, tests: r.tests, fingerprint: c.fingerprint, hunks: c.hunks, path: c.path, truncated: false, code_omitted: false,
        }
    }).collect();
    // Riskiest first; then in the order that makes the change easiest to follow.
    let weight = |f: &FileTriage| f.reasons.iter().map(|x| if x.code == "violation" && x.level == STRONG { 100 } else if x.level == STRONG { 10 } else if x.level == WEAK { 1 } else { 0 }).sum::<i32>();
    let rank = |list: &[&str], x: &str| list.iter().position(|l| *l == x);
    files.sort_by(|x, y| rank(&LEVELS, x.level).cmp(&rank(&LEVELS, y.level))
        .then_with(|| if x.level == "read" { weight(y).cmp(&weight(x)) } else { std::cmp::Ordering::Equal })
        .then_with(|| loc_cmp(x.group.as_deref().unwrap_or(""), y.group.as_deref().unwrap_or("")))
        .then_with(|| rank(&STAGES, x.stage).cmp(&rank(&STAGES, y.stage)))
        .then_with(|| x.path.cmp(&y.path)));
    let tally = |l: Option<&str>| {
        let fs = files.iter().filter(|f| l.is_none_or(|l| f.level == l));
        fs.fold(Tally::default(), |t, f| Tally { files: t.files + 1, lines: t.lines + f.added + f.removed })
    };
    let summary = Summary { read: tally(Some("read")), skim: tally(Some("skim")), mechanical: tally(Some("mechanical")), total: tally(None) };
    Triage { summary, files }
}
