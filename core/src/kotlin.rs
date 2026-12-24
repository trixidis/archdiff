//! Lightweight Kotlin declaration extractor (port of src/kotlin.js). Comments and strings are
//! blanked, brace depth tracked, declarations read at the start of a line.
use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

const ANN: &str = r"(?:@[A-Za-z0-9_.:]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?\s+)*";
const WORDS: &str = "public|private|internal|protected|abstract|open|final|sealed|data|enum|inner|value|annotation|expect|actual|override|suspend|inline|operator|infix|tailrec|external|const|lateinit|companion";

fn mods(extra: &str) -> String { format!(r"((?:(?:{WORDS}{extra})\s+)*)") }

static CLASS_RE: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
    fancy_regex::Regex::new(&format!(r"^{ANN}{}(class|interface|object)(?![A-Za-z0-9_])\s*([A-Za-z0-9_]+|`[^`]+`)?", mods(r"|fun(?=\s+interface)"))).unwrap()
});
static FUN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^{ANN}{}fun(?-u:\b)\s*(<[^>]*(?:<[^>]*>[^>]*)*>\s*)?(?:((?:[A-Za-z0-9_?]|<(?:[^<>]|<[^<>]*>)*>)(?:[A-Za-z0-9_.?]|<(?:[^<>]|<[^<>]*>)*>)*?)\.)?([A-Za-z0-9_]+|`[^`]+`)\s*\(", mods(""))).unwrap()
});
static INIT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^{ANN}{}(init\s*\{{|constructor\s*\()", mods(""))).unwrap());
static PROP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^{ANN}{}(val|var)\s+(<[^>]*>\s*)?(?:([^\s(=:]+)\.)?([A-Za-z0-9_]+|`[^`]+`)", mods(""))).unwrap()
});
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
static LEAD_ANN: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"^\s*{ANN}")).unwrap());
static PARAM_MOD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(vararg|noinline|crossinline)\s+").unwrap());
static CTOR_PROP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:(?:private|public|internal|protected|override|open)\s+)*(val|var)\s+([A-Za-z0-9_]+)\s*:\s*(.+)$").unwrap());
static VIS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?-u:\b)(public|private|internal|protected)(?-u:\b)").unwrap());
static GENERICS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*<[^{(\n]*?>").unwrap());
static BY_WHERE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s(by|where)\s").unwrap());
static TRAILING_NOISE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*(@[A-Za-z0-9_.]+(\(.*\))?|//.*|/\*.*|\*.*|)\s*$").unwrap());
static OPEN_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[,:(]$").unwrap());
static CONTINUES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[,:).{]|^where(?-u:\b)").unwrap());

pub fn ws(s: &str) -> String { SPACES.replace_all(s, " ").trim().to_string() }

#[derive(Clone, Debug, Serialize)]
pub struct Member {
    pub kind: String,
    pub name: String,
    pub signature: String,
    pub visibility: String,
    pub line: usize,
    pub text: String,
    pub param_types: String,
}

#[derive(Clone, Debug)]
pub struct Class { pub name: String, pub kind: String, pub signature: String, pub visibility: String, pub line: usize, pub members: Vec<Member> }

/// Replace comments and string contents with spaces, keeping byte offsets and newlines.
pub fn blank(src: &str) -> String {
    let s = src.as_bytes();
    let mut out = s.to_vec();
    let n = s.len();
    let at = |i: usize| *s.get(i).unwrap_or(&0);
    let mut fill = |a: usize, b: usize| {
        let mut b = b.min(n);
        while !src.is_char_boundary(b) { b += 1; } // never cut a character in half
        for k in a..b { if out[k] != b'\n' { out[k] = b' '; } }
    };
    let mut i = 0;
    while i < n {
        let (c, d) = (s[i], at(i + 1));
        if c == b'/' && d == b'/' { let mut j = i; while j < n && s[j] != b'\n' { j += 1; } fill(i, j); i = j; }
        else if c == b'/' && d == b'*' {
            let (mut j, mut depth) = (i + 2, 1);
            while j < n && depth > 0 {
                if s[j] == b'/' && at(j + 1) == b'*' { depth += 1; j += 2; }
                else if s[j] == b'*' && at(j + 1) == b'/' { depth -= 1; j += 2; }
                else { j += 1; }
            }
            fill(i, j); i = j;
        } else if c == b'"' && d == b'"' && at(i + 2) == b'"' {
            let mut j = i + 3;
            while j < n && !(s[j] == b'"' && at(j + 1) == b'"' && at(j + 2) == b'"') { j += 1; }
            while at(j + 3) == b'"' { j += 1; }
            fill(i + 1, j + 2); i = j + 3;
        } else if c == b'"' {
            let (mut j, mut tpl) = (i + 1, 0);
            while j < n {
                if s[j] == b'\\' { j += 2; continue; }
                if s[j] == b'$' && at(j + 1) == b'{' { tpl += 1; j += 2; continue; }
                if tpl > 0 && s[j] == b'}' { tpl -= 1; j += 1; continue; }
                if tpl == 0 && (s[j] == b'"' || s[j] == b'\n') { break; }
                j += 1;
            }
            fill(i + 1, j); i = j + 1;
        } else if c == b'\'' {
            let mut j = i + 1;
            if at(j) == b'\\' { j += 2; } else { j += 1; while j < n && s[j] & 0xC0 == 0x80 { j += 1; } }
            while j < n && j < i + 10 && s[j] != b'\'' { j += 1; }
            fill(i + 1, j); i = j + 1;
        } else { i += 1; }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn match_close(text: &[u8], open: usize) -> usize {
    let o = text[open];
    let c = match o { b'(' => b')', b'{' => b'}', _ => b'>' };
    let mut depth = 0;
    for i in open..text.len() {
        if text[i] == o { depth += 1; }
        else if text[i] == c { depth -= 1; if depth == 0 { return i; } }
    }
    text.len() - 1
}

/// Split on top-level commas (ignoring those inside () <> [] {}).
fn split_top(s: &str) -> Vec<String> {
    let (mut parts, mut depth, mut cur) = (Vec::new(), 0i32, String::new());
    for ch in s.chars() {
        if "(<[{".contains(ch) { depth += 1; } else if ")>]}".contains(ch) { depth -= 1; }
        if ch == ',' && depth == 0 { parts.push(std::mem::take(&mut cur)); } else { cur.push(ch); }
    }
    if !cur.trim().is_empty() { parts.push(cur); }
    parts
}

fn strip_default(p: &str) -> &str {
    let b = p.as_bytes();
    let mut depth = 0i32;
    for i in 0..b.len() {
        let ch = b[i];
        if b"(<[{".contains(&ch) { depth += 1; }
        else if b")>]}".contains(&ch) && !(i > 0 && b[i - 1] == b'-') { depth -= 1; }
        else if ch == b'=' && depth == 0 && b.get(i + 1) != Some(&b'>') { return &p[..i]; }
    }
    p
}

fn clean_param(p: &str) -> String {
    let a = LEAD_ANN.replace(strip_default(p), "");
    ws(&PARAM_MOD.replace(&a, "${1} "))
}
fn params_of(s: &str) -> Vec<String> { split_top(s).iter().map(|p| clean_param(p)).filter(|p| !p.is_empty()).collect() }

/// A type annotation starting just after ':', up to '=', '{', 'by', 'where' or end of line.
fn read_type(text: &str, i: usize) -> String {
    let b = text.as_bytes();
    let (mut depth, mut j) = (0i32, i);
    while j < b.len() {
        let ch = b[j];
        if b"(<[".contains(&ch) { depth += 1; }
        else if b")]".contains(&ch) || (ch == b'>' && b[j - 1] != b'-') { depth -= 1; }
        else if depth <= 0 && b"={\n;".contains(&ch) { break; }
        else if depth <= 0 && text.is_char_boundary(j) && BY_WHERE.is_match(&text[j..]) { break; }
        j += 1;
    }
    ws(&text[i..j.min(b.len())])
}

fn visibility_of(mods: &str) -> String { VIS.captures(mods).map(|m| m[1].to_string()).unwrap_or_else(|| "public".into()) }
fn has_word(s: &str, w: &str) -> bool { s.split_whitespace().any(|x| x == w) }

struct ScopeData { class: Class, depth: i32, end: usize, list: Vec<(Option<usize>, usize)> } // (member index, start)

/// Top-level functions and properties are grouped in a pseudo-class whose kind is "file".
pub fn parse_kotlin(src: &str, file_name: &str) -> Vec<Class> {
    let text = blank(src);
    let t = text.as_bytes();
    let n = t.len();
    let mut depth_at = vec![0i32; n + 1];
    let mut depth = 0;
    for i in 0..n { depth_at[i] = depth; if t[i] == b'{' { depth += 1; } else if t[i] == b'}' { depth -= 1; } }
    depth_at[n] = depth;
    let mut starts = vec![0usize];
    for (i, c) in t.iter().enumerate() { if *c == b'\n' { starts.push(i + 1); } }
    let line_of = |idx: usize| starts.partition_point(|s| *s <= idx);

    let file = Class { name: file_name.into(), kind: "file".into(), signature: String::new(), visibility: "public".into(), line: 1, members: vec![] };
    // Scope 0 is the file; the others are class bodies, in order of appearance.
    let mut scopes = vec![ScopeData { class: file, depth: 0, end: n, list: vec![] }];
    let mut order: Vec<usize> = vec![]; // classes, in declaration order
    let mut stack = vec![0usize];
    let mut skip_until = 0usize;
    let mut line_start = 0usize;
    while line_start <= n {
        let nl = text.get(line_start..).and_then(|r| r.find('\n')).map(|k| line_start + k).unwrap_or(n);
        let mut p = line_start;
        while p < nl && (t[p] == b' ' || t[p] == b'\t') { p += 1; }
        if p < nl && p >= skip_until && text.is_char_boundary(p) {
            while stack.len() > 1 && p >= scopes[*stack.last().unwrap()].end { stack.pop(); }
            let cur = *stack.last().unwrap();
            if depth_at[p] == scopes[cur].depth {
                let mut limit = n.min(p + 2000);
                while !text.is_char_boundary(limit) { limit -= 1; }
                let rest = &text[p..limit];
                if let Ok(Some(m)) = CLASS_RE.captures(rest) {
                    let mods = m.get(1).map(|x| x.as_str()).unwrap_or("").to_string();
                    let word = m.get(2).unwrap().as_str().to_string();
                    let m0 = m.get(0).unwrap().end();
                    let kind = if has_word(&mods, "enum") { "enum".into() } else if has_word(&mods, "data") { "data class".into() }
                        else if has_word(&mods, "sealed") { format!("sealed {word}") } else if has_word(&mods, "companion") { "companion object".into() }
                        else if has_word(&mods, "fun") { "fun interface".into() } else { word.clone() };
                    let simple = m.get(3).map(|x| x.as_str()).unwrap_or("Companion").replace('`', "");
                    let parent = if cur == 0 { String::new() } else { format!("{}.", scopes[cur].class.name) };
                    // Header: generics, constructor, supertypes, up to the body brace (if any).
                    let mut j = p + m0;
                    let (mut ctor, mut supers, mut body, mut paren) = (String::new(), Vec::<u8>::new(), None, 0i32);
                    if t.get(j) == Some(&b'<') { j = match_close(t, j) + 1; }
                    while j < n {
                        let ch = t[j];
                        if ch == b'(' {
                            if paren == 0 && ctor.is_empty() && supers.is_empty() { let close = match_close(t, j); ctor = text[j + 1..close.max(j + 1)].to_string(); j = close + 1; continue; }
                            paren += 1;
                        } else if ch == b')' { paren -= 1; }
                        else if paren == 0 && ch == b'{' { body = Some(j); break; }
                        else if paren == 0 && ch == b':' && supers.is_empty() { supers.push(b' '); j += 1; continue; }
                        else if paren == 0 && ch == b'\n' {
                            let before = text[p..j].trim_end();
                            let mut e = n.min(j + 200);
                            while !text.is_char_boundary(e) { e -= 1; }
                            let after = text[(j + 1).min(e)..e].trim_start();
                            if !OPEN_END.is_match(before) && !CONTINUES.is_match(after) { break; }
                        }
                        if !supers.is_empty() { supers.push(ch); }
                        j += 1;
                    }
                    let header_end = body.unwrap_or(j.min(n));
                    let supers = String::from_utf8_lossy(&supers).into_owned();
                    let supers = ws(supers.strip_suffix('{').unwrap_or(&supers));
                    let ctor_params = if ctor.is_empty() { vec![] } else { params_of(&ctor) };
                    let generics = GENERICS.find(&text[p + m0..]).map(|g| ws(g.as_str())).unwrap_or_default();
                    let signature = ws(&format!("{} {word} {simple}{generics}{}{}", ws(&mods),
                        if ctor.is_empty() { String::new() } else { format!("({})", ctor_params.join(", ")) },
                        if supers.is_empty() { String::new() } else { format!(" : {supers}") }));
                    let line = line_of(p);
                    let mut class = Class { name: format!("{parent}{simple}"), kind, signature, visibility: visibility_of(&mods), line, members: vec![] };
                    for cp in &ctor_params {
                        if let Some(pm) = CTOR_PROP.captures(cp) {
                            class.members.push(Member { kind: pm[1].into(), name: pm[2].into(), signature: cp.clone(), visibility: visibility_of(cp), line, text: String::new(), param_types: String::new() });
                        }
                    }
                    scopes[cur].list.push((None, line_start));
                    let idx = scopes.len();
                    order.push(idx);
                    let end = body.map(|b| match_close(t, b));
                    scopes.push(ScopeData { class, depth: body.map(|b| depth_at[b] + 1).unwrap_or(-99), end: end.unwrap_or(0), list: vec![] });
                    if let Some(b) = body {
                        stack.push(idx);
                        skip_until = b + 1;
                        // One-line body (`companion object { const val X = 1 }`): read the rest of this line too.
                        if b < nl { line_start = b + 1; continue; }
                    } else { skip_until = header_end; }
                } else if let Some(m) = FUN_RE.captures(rest) {
                    let open = p + m.get(0).unwrap().end() - 1;
                    let close = match_close(t, open);
                    let params = params_of(&text[open + 1..close.max(open + 1)]);
                    let mut k = close + 1;
                    while k < n && (t[k] == b' ' || t[k] == b'\t') { k += 1; }
                    let ret = if t.get(k) == Some(&b':') { read_type(&text, k + 1) } else if t.get(k) == Some(&b'=') { "(inféré)".into() } else { "Unit".into() };
                    let mods = m.get(1).map(|x| x.as_str()).unwrap_or("");
                    let name = m.get(4).unwrap().as_str().replace('`', "");
                    let recv = m.get(3).map(|r| format!("{}.", r.as_str())).unwrap_or_default();
                    let generics = m.get(2).map(|g| format!("{} ", ws(g.as_str()))).unwrap_or_default();
                    let member = Member {
                        kind: "fun".into(), name: format!("{recv}{name}"),
                        signature: ws(&format!("{} fun {generics}{recv}{name}({}): {ret}", ws(mods), params.join(", "))),
                        visibility: visibility_of(mods), line: line_of(p), text: String::new(),
                        param_types: params.iter().map(|x| match x.find(':') { Some(c) => x[c + 1..].trim_start().to_string(), None => x.clone() }).collect::<Vec<_>>().join(","),
                    };
                    let at = scopes[cur].class.members.len();
                    scopes[cur].list.push((Some(at), line_start));
                    scopes[cur].class.members.push(member);
                    skip_until = close + 1;
                } else if let Some(m) = (cur != 0).then(|| INIT_RE.captures(rest)).flatten() {
                    let is_init = m[2].starts_with("init");
                    let open = p + m.get(0).unwrap().end() - 1;
                    let mods = m.get(1).map(|x| x.as_str()).unwrap_or("");
                    let member = if is_init {
                        let same = scopes[cur].class.members.iter().filter(|x| x.kind == "init").count();
                        Member { kind: "init".into(), name: if same > 0 { format!("init #{}", same + 1) } else { "init".into() }, signature: "init { … }".into(), visibility: "public".into(), line: line_of(p), text: String::new(), param_types: String::new() }
                    } else {
                        let close = match_close(t, open);
                        let params = params_of(&text[open + 1..close.max(open + 1)]).join(", ");
                        Member { kind: "constructor".into(), name: "constructor".into(), signature: ws(&format!("{} constructor({params})", ws(mods))), visibility: visibility_of(mods), line: line_of(p), text: String::new(), param_types: params }
                    };
                    let at = scopes[cur].class.members.len();
                    scopes[cur].list.push((Some(at), line_start));
                    scopes[cur].class.members.push(member);
                    skip_until = if is_init { open + 1 } else { match_close(t, open) + 1 };
                } else if let Some(m) = PROP_RE.captures(rest) {
                    let mut k = p + m.get(0).unwrap().end();
                    while k < n && (t[k] == b' ' || t[k] == b'\t') { k += 1; }
                    let ty = if t.get(k) == Some(&b':') { read_type(&text, k + 1) } else { String::new() };
                    let mods = m.get(1).map(|x| x.as_str()).unwrap_or("");
                    let name = m[5].replace('`', "");
                    let recv = m.get(4).map(|r| format!("{}.", r.as_str())).unwrap_or_default();
                    let member = Member {
                        kind: m[2].into(), name: format!("{recv}{name}"),
                        signature: ws(&format!("{} {} {recv}{name}{}", ws(mods), &m[2], if ty.is_empty() { String::new() } else { format!(": {ty}") })),
                        visibility: visibility_of(mods), line: line_of(p), text: String::new(), param_types: String::new(),
                    };
                    let at = scopes[cur].class.members.len();
                    scopes[cur].list.push((Some(at), line_start));
                    scopes[cur].class.members.push(member);
                }
            }
        }
        line_start = nl + 1;
    }

    // Source text of each member: from its line to the next sibling's line (or the end of its scope).
    for (i, scope) in scopes.iter_mut().enumerate() {
        for k in 0..scope.list.len() {
            let (Some(mi), start) = scope.list[k] else { continue };
            let mut end = match scope.list.get(k + 1) { Some(next) => next.1, None if i == 0 => n, None => scope.end };
            // Offsets of the blanked text are byte offsets of the source too.
            end = end.min(src.len()).max(start.min(src.len()));
            while !src.is_char_boundary(end) { end -= 1; }
            let Some(chunk) = src.get(start..end) else { continue };
            let mut lines: Vec<&str> = chunk.trim_end().split('\n').collect();
            // Pull back over trailing blank lines, comments and annotations of the next declaration.
            while lines.len() > 1 && TRAILING_NOISE.is_match(lines[lines.len() - 1].trim_end_matches('\r')) { lines.pop(); }
            scope.class.members[mi].text = lines.join("\n");
        }
    }
    let mut result: Vec<Class> = order.iter().map(|i| scopes[*i].class.clone()).collect();
    if !scopes[0].class.members.is_empty() { result.insert(0, scopes[0].class.clone()); }
    result
}
