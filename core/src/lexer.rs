//! Kotlin lexer and declaration scanner for the triage (port of src/lexer.js).
//! Not a parser: when in doubt it reports a difference, so a change is never wrongly called harmless.
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use std::sync::LazyLock;

const OPS: &[&str] = &["===", "!==", "..<", "?.", "?:", "!!", "::", "->", "==", "!=", "<=", ">=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", ".."];
static CHAR_LIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^'(?:\\u[0-9a-fA-F]{4}|\\.|[^\\'\n]{1,2})'").unwrap());
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}_][\p{L}\p{N}_]*").unwrap());
static LETTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}_]$").unwrap());
static ALNUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_]$").unwrap());

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind { Id, Num, Str, Op, Comment, Nl }

#[derive(Clone, Debug)]
pub struct Tok { pub t: Kind, pub v: String, pub line: usize, pub end_line: usize, pub nl: bool, pub ws: bool }

impl Tok {
    pub fn is(&self, v: &str) -> bool { self.v == v }
}

fn char_at(s: &str, i: usize) -> char { s[i..].chars().next().unwrap_or('\0') }
fn id_start(c: char) -> bool { if c.is_ascii() { c.is_ascii_alphabetic() || c == '_' } else { LETTER.is_match(c.encode_utf8(&mut [0; 4])) } }
fn id_part(c: char) -> bool { if c.is_ascii() { c.is_ascii_alphanumeric() || c == '_' } else { ALNUM.is_match(c.encode_utf8(&mut [0; 4])) } }

struct Scan<'a> { s: &'a str, b: &'a [u8], broken: bool }

impl Scan<'_> {
    fn at(&self, i: usize) -> u8 { *self.b.get(i).unwrap_or(&0) }
    fn starts(&self, i: usize, p: &str) -> bool { i <= self.b.len() && self.b[i..].starts_with(p.as_bytes()) }

    /// End of a string literal starting at p, templates included.
    fn string_end(&mut self, mut p: usize) -> usize {
        let n = self.b.len();
        let raw = self.starts(p, "\"\"\"");
        p += if raw { 3 } else { 1 };
        while p < n {
            if raw && self.starts(p, "\"\"\"") { p += 3; while self.at(p) == b'"' { p += 1; } return p; }
            if !raw && self.at(p) == b'"' { return p + 1; }
            if !raw && self.at(p) == b'\n' { break; }
            if !raw && self.at(p) == b'\\' { p += 2; continue; }
            if self.at(p) == b'$' && self.at(p + 1) == b'{' { p = self.template_end(p + 2); continue; }
            p += 1;
        }
        self.broken = true;
        p.min(n)
    }
    fn template_end(&mut self, mut p: usize) -> usize {
        let n = self.b.len();
        let mut depth = 1;
        while p < n {
            match self.at(p) {
                b'"' => { p = self.string_end(p); continue; }
                b'\'' => { p = self.char_end(p); continue; }
                b'{' => depth += 1,
                b'}' => { depth -= 1; if depth == 0 { return p + 1; } }
                _ => {}
            }
            p += 1;
        }
        self.broken = true;
        n
    }
    fn char_end(&mut self, p: usize) -> usize {
        match CHAR_LIT.find(&self.s[p..]) {
            Some(m) => p + m.end(),
            None => { self.broken = true; p + 1 }
        }
    }
    /// Kotlin block comments nest.
    fn comment_end(&mut self, mut p: usize) -> usize {
        let n = self.b.len();
        let mut depth = 0;
        while p < n {
            if self.starts(p, "/*") { depth += 1; p += 2; }
            else if self.starts(p, "*/") { p += 2; depth -= 1; if depth == 0 { return p; } }
            else { p += 1; }
        }
        self.broken = true;
        n
    }
}

pub fn tokenize(src: &str) -> (Vec<Tok>, bool) {
    let mut sc = Scan { s: src, b: src.as_bytes(), broken: false };
    let n = src.len();
    let mut toks = Vec::new();
    let (mut i, mut line, mut nl, mut ws) = (0usize, 1usize, true, true);
    while i < n {
        // Escapes may leave the cursor inside a multi-byte character.
        while !src.is_char_boundary(i) { i += 1; }
        if i >= n { break; }
        let c = char_at(src, i);
        if c == '\n' { line += 1; nl = true; ws = true; i += 1; continue; }
        if c.is_whitespace() || c == '\u{FEFF}' { ws = true; i += c.len_utf8(); continue; }
        let mut j = i + c.len_utf8();
        let mut t = Kind::Op;
        let mut v: Option<String> = None;
        if sc.starts(i, "//") { t = Kind::Comment; while j < n && sc.at(j) != b'\n' { j += 1; } }
        else if sc.starts(i, "/*") { t = Kind::Comment; j = sc.comment_end(i); }
        else if c == '"' { t = Kind::Str; j = sc.string_end(i); }
        else if c == '\'' { t = Kind::Str; j = sc.char_end(i); }
        else if c == '`' {
            t = Kind::Id;
            match src[i + 1..].find('`') {
                Some(k) => { j = i + 1 + k + 1; v = Some(src[i + 1..j - 1].to_string()); }
                None => { sc.broken = true; j = n; v = Some(src[i + 1..].to_string()); }
            }
        } else if c.is_ascii_digit() {
            t = Kind::Num;
            let hex = sc.starts(i, "0x") || sc.starts(i, "0X");
            while j < n {
                let d = sc.at(j);
                if d.is_ascii_alphanumeric() || d == b'_' || (d == b'.' && sc.at(j + 1).is_ascii_digit()) || ((d == b'+' || d == b'-') && matches!(sc.at(j - 1), b'e' | b'E') && !hex) { j += 1; } else { break; }
            }
        } else if id_start(c) {
            t = Kind::Id;
            while j < n { let d = char_at(src, j); if !id_part(d) { break; } j += d.len_utf8(); }
        } else if let Some(op) = OPS.iter().find(|o| sc.starts(i, o)) { j = i + op.len(); }
        let mut j = j.min(n);
        while !src.is_char_boundary(j) { j += 1; }
        let text = &src[i..j];
        let start = line;
        line += text.matches('\n').count();
        toks.push(Tok { t, v: v.unwrap_or_else(|| text.replace('\r', "")), line: start, end_line: line, nl, ws });
        // A block comment does not hide the newline that precedes the next token.
        if t != Kind::Comment { nl = false; } else if line > start { nl = true; }
        ws = t == Kind::Comment;
        i = j;
    }
    (toks, sc.broken)
}

/// Canonical form: two sources with the same form differ only by layout.
/// Newlines are kept where Kotlin gives them a meaning (`a\n-b` is not `a - b`).
pub fn canonical(toks: &[Tok]) -> Vec<Tok> {
    let jumps = |s: &str| matches!(s, "return" | "break" | "continue" | "throw");
    let mut out = Vec::with_capacity(toks.len());
    for (i, t) in toks.iter().enumerate() {
        if t.t == Kind::Op && t.is(",") {
            if let Some(next) = toks.get(i + 1) {
                if next.t == Kind::Op && matches!(next.v.as_str(), ")" | "]" | "}" | ">" | "->") { continue; } // trailing comma
            }
        }
        if t.nl && i > 0 {
            let jump = jumps(&toks[i - 1].v) || (i >= 3 && toks[i - 2].is("@") && jumps(&toks[i - 3].v));
            if jump || (t.t == Kind::Op && t.v.starts_with(['-', '+', '(', '[', '{'])) {
                out.push(Tok { t: Kind::Nl, v: "\n".into(), line: 0, end_line: 0, nl: false, ws: false });
            }
        }
        let mut x = t.clone();
        if t.t == Kind::Op && t.is("@") && t.ws { x.v = " @".into(); }
        out.push(x);
    }
    out
}

pub fn same_tokens(a: &[Tok], b: &[Tok]) -> bool {
    a.len() == b.len() && a.iter().zip(b).all(|(x, y)| x.t == y.t && x.v == y.v)
}

fn is_modifier(s: &str) -> bool {
    "public private protected internal open abstract sealed data inner enum annotation value inline noinline crossinline infix operator suspend override lateinit const expect actual external tailrec final companion".split(' ').any(|m| m == s)
}
pub fn is_decl_word(s: &str) -> bool { matches!(s, "class" | "interface" | "object" | "fun" | "val" | "var" | "typealias") }

/// Source text of tokens, with the fewest spaces that keep identifiers apart.
pub fn compact<'a>(toks: impl IntoIterator<Item = &'a Tok>) -> String {
    let mut s = String::new();
    let mut prev: Option<Kind> = None;
    for t in toks {
        if matches!(prev, Some(p) if p != Kind::Op) && t.t != Kind::Op { s.push(' '); }
        s.push_str(&t.v);
        prev = Some(t.t);
    }
    s
}

#[derive(Clone, Debug)]
pub struct Decl { pub name: String, pub path: String, pub kind: String, pub sig: String, pub is_private: bool, pub top: bool }

#[derive(Clone, Default)]
struct Scope { is_type: bool, path: String, is_private: bool, parens: usize }

/// Declarations outside function bodies.
fn declarations(body: &[Tok]) -> Vec<Decl> {
    let mut out = Vec::new();
    let mut scopes: Vec<Scope> = Vec::new();
    let mut parens = 0usize;
    let mut pending: Option<Scope> = None; // type declaration whose `{` is still to come
    let v = |i: usize| body.get(i).map(|t| t.v.as_str()).unwrap_or("");
    let mut i = 0;
    while i < body.len() {
        let t = &body[i];
        let at = i;
        i += 1;
        if t.t == Kind::Op {
            match t.v.as_str() {
                "(" | "[" => parens += 1,
                ")" | "]" => parens = parens.saturating_sub(1),
                "{" => { let mut s = pending.take().unwrap_or_default(); s.parens = parens; scopes.push(s); parens = 0; }
                "}" => { parens = scopes.pop().map(|s| s.parens).unwrap_or(0); pending = None; }
                _ => {}
            }
            continue;
        }
        if parens > 0 || t.t != Kind::Id || !is_decl_word(&t.v) || scopes.iter().any(|s| !s.is_type) { continue; }
        let i0 = at;
        if i0 > 0 && ["=", "(", ",", "->", ":", "?:", "::", ".", "?.", "==", "return", "by", "in", "is", "as", "&&", "||", "+"].contains(&v(i0 - 1)) { continue; }
        if t.is("fun") && v(i0 + 1) == "interface" { continue; }
        let mut mods: Vec<&str> = Vec::new();
        let mut k = i0;
        while k > 0 && body[k - 1].t == Kind::Id && (is_modifier(&body[k - 1].v) || body[k - 1].is("fun")) { k -= 1; mods.insert(0, &body[k].v); }

        // Header: up to the body, the initialiser, or a line break that ends the declaration.
        let tv = t.v.as_str();
        let mut end = i0 + 1;
        let mut depth = 0usize;
        while end < body.len() {
            let x = &body[end];
            let p = &body[end - 1];
            let xv = x.v.as_str();
            if x.t == Kind::Op && (xv == "(" || xv == "[") { depth += 1; }
            else if x.t == Kind::Op && (xv == ")" || xv == "]") { if depth == 0 { break; } depth -= 1; }
            else if depth == 0 && (xv == "{" || xv == "}" || (xv == "=" && tv != "typealias") || xv == ";" || ((xv == "get" || xv == "set") && (tv == "val" || tv == "var") && v(end + 1) == "(") || (xv == "by" && tv != "class" && tv != "object")) { break; }
            else if depth == 0 && x.nl && !(x.t == Kind::Op && [":", ",", ".", "->", "<", ">"].contains(&xv)) && xv != "where" && !(p.t == Kind::Op && [":", ",", ".", "->", "<", "="].contains(&p.v.as_str())) {
                // `class A\n(…)` and `class A\nconstructor(…)` go on; anything else is a new statement.
                if !((tv == "class" || tv == "fun") && (xv == "(" || xv == "constructor")) { break; }
            }
            end += 1;
        }
        let head = &body[i0..end];
        let is_type = matches!(tv, "class" | "interface" | "object");
        let mut name: Option<String> = None;
        if is_type || tv == "typealias" {
            name = Some(match head.get(1) { Some(h) if h.t == Kind::Id => h.v.clone(), _ => "Companion".into() });
        } else {
            let mut angle = 0i32;
            for x in &head[1..] {
                if x.is("<") { angle += 1; }
                else if x.is(">") { angle -= 1; }
                else if angle == 0 && x.t == Kind::Op && (x.is(":") || (x.is("(") && name.is_some())) { break; }
                else if angle == 0 && x.t == Kind::Id { name = Some(x.v.clone()); }
            }
        }
        let Some(name) = name else { continue };
        let owner = scopes.last();
        let is_private = mods.contains(&"private") || owner.is_some_and(|o| o.is_private);
        let path = match owner { Some(o) => format!("{}.{}", o.path, name), None => name.clone() };
        let shown: Vec<Tok> = canonical(head).into_iter().filter(|x| x.t != Kind::Nl).map(|mut x| { x.v = x.v.trim().to_string(); x }).collect();
        let mut sig: Vec<String> = mods.iter().filter(|m| **m != "public").map(|m| m.to_string()).collect();
        sig.push(compact(&shown));
        out.push(Decl { name, path: path.clone(), kind: tv.to_string(), sig: sig.join(" "), is_private, top: owner.is_none() });
        if is_type { pending = Some(Scope { is_type: true, path, is_private, parens: 0 }); }
        i = end;
        // The `{` right after a type header opens its body; otherwise the type has none.
        if is_type && v(end) != "{" { pending = None; }
    }
    out
}

/// Everything the triage needs to know about one Kotlin source.
pub struct Analysis {
    pub broken: bool,
    pub pkg: String,
    pub imports: IndexMap<String, String>,
    pub wildcards: Vec<String>,
    pub body: Vec<Tok>,
    pub canon: Vec<Tok>,
    pub decls: Vec<Decl>,
    pub ids: IndexSet<String>,
    pub comments: Vec<Tok>,
}

pub fn analyze(src: &str) -> Analysis {
    let (toks, broken) = tokenize(src);
    let (comments, code): (Vec<Tok>, Vec<Tok>) = toks.into_iter().partition(|t| t.t == Kind::Comment);
    let (mut pkg, mut imports, mut wildcards, mut body) = (String::new(), IndexMap::new(), Vec::new(), Vec::new());
    let mut i = 0;
    let mut header = true;
    while i < code.len() {
        let t = &code[i];
        if header && t.nl && t.t == Kind::Id && (t.is("package") || t.is("import")) {
            let mut parts: Vec<&str> = Vec::new();
            let mut j = i + 1;
            let (mut star, mut alias) = (false, None);
            while j < code.len() && !code[j].nl {
                if code[j].is(";") { j += 1; break; }
                if code[j].is("*") { star = true; }
                else if code[j].is("as") { alias = code.get(j + 1).map(|x| x.v.clone()); j += 1; }
                else if code[j].t == Kind::Id { parts.push(&code[j].v); }
                j += 1;
            }
            let name = parts.join(".");
            if t.is("package") { pkg = name; }
            else if star { wildcards.push(name); }
            else { imports.insert(alias.unwrap_or_else(|| parts.last().copied().unwrap_or("").to_string()), name); }
            i = j;
            continue;
        }
        if t.t == Kind::Id && is_decl_word(&t.v) { header = false; }
        body.push(t.clone());
        i += 1;
    }
    let mut ids: IndexSet<String> = body.iter().filter(|t| t.t == Kind::Id).map(|t| t.v.clone()).collect();
    // `"$name"` and `"${name}"` use names too.
    for t in body.iter().filter(|t| t.t == Kind::Str && t.v.contains('$')) {
        for m in WORD.find_iter(&t.v) { ids.insert(m.as_str().to_string()); }
    }
    wildcards.sort();
    let canon = canonical(&body);
    let decls = declarations(&body);
    Analysis { broken, pkg, imports, wildcards, body, canon, decls, ids, comments }
}
