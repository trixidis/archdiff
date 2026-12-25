//! Go to declaration and find usages, for the review page (⌘B). There is no type resolution:
//! imports and packages settle top-level names, anything else is matched by name and said so.
use crate::graph::read_kotlin;
use crate::kotlin::parse_kotlin;
use crate::lexer::{analyze, Analysis, Kind};
use indexmap::{IndexMap, IndexSet};
use serde::Serialize;
use std::path::Path;

const MAX_USAGES: usize = 200;

#[derive(Serialize, Clone, Debug)]
pub struct Declaration {
    pub file: String,
    pub line: usize,
    pub signature: String,
    /// Enclosing class, empty at top level.
    pub container: String,
    #[serde(skip)]
    name: String,
}

#[derive(Serialize, Debug)]
pub struct Usage { pub file: String, pub line: usize, pub text: String }

#[derive(Serialize, Debug)]
pub struct Symbol {
    pub name: String,
    /// The clicked line declares the name: the page then shows the usages.
    pub here: bool,
    pub declarations: Vec<Declaration>,
    pub usages: Vec<Usage>,
    pub total: usize,
    /// Matched by name only: there may be namesakes.
    pub approximate: bool,
}

struct Source { text: String, analysis: Analysis }

pub struct Index { files: IndexMap<String, Source>, declarations: Vec<Declaration> }

fn qualified(pkg: &str, name: &str) -> String { if pkg.is_empty() { name.into() } else { format!("{pkg}.{name}") } }

/// First line at or after `from` where the name appears as an identifier.
fn line_of(a: &Analysis, name: &str, from: usize) -> usize {
    a.body.iter().find(|t| t.line >= from && t.t == Kind::Id && t.v == name).map_or(from, |t| t.line)
}

fn declarations(file: &str, src: &str, a: &Analysis) -> Vec<Declaration> {
    let mut out = vec![];
    let mut add = |name: &str, line: usize, signature: String, container: &str| {
        out.push(Declaration { file: file.into(), line, signature, container: container.into(), name: name.into() });
    };
    for c in parse_kotlin(src, "file.kt") {
        let top_level = c.kind == "file";
        let container = if top_level { "" } else { &c.name };
        if !top_level {
            let (outer, name) = c.name.rsplit_once('.').unwrap_or(("", &c.name));
            add(name, line_of(a, name, c.line), c.signature.clone(), outer);
        }
        for m in &c.members {
            if m.kind == "init" || m.kind == "constructor" { continue; }
            let name = m.name.rsplit('.').next().unwrap_or(&m.name);
            // Constructor properties carry the class's line: find their own.
            add(name, line_of(a, name, m.line), m.signature.clone(), container);
        }
    }
    for w in a.body.windows(2) {
        if w[0].v == "typealias" && w[1].t == Kind::Id { add(&w[1].v, w[1].line, format!("typealias {}", w[1].v), ""); }
    }
    out
}

impl Index {
    pub fn build(repo: &Path, rev: &str) -> Result<Index, String> {
        Ok(Index::from_sources(read_kotlin(repo, rev)?))
    }

    fn from_sources(sources: Vec<(String, String)>) -> Index {
        let (mut files, mut all) = (IndexMap::new(), vec![]);
        for (file, text) in sources {
            let analysis = analyze(&text);
            all.extend(declarations(&file, &text, &analysis));
            files.insert(file, Source { text, analysis });
        }
        Index { files, declarations: all }
    }

    /// Only files of the index can be read.
    pub fn source(&self, file: &str) -> Option<&str> { self.files.get(file).map(|s| s.text.as_str()) }

    /// The fully qualified name a top-level declaration is imported by.
    fn fqn(&self, d: &Declaration) -> Option<String> {
        d.container.is_empty().then(|| qualified(&self.files[&d.file].analysis.pkg, &d.name))
    }

    /// Among top-level declarations, the one this file's imports and package point to.
    fn visible(&self, a: &Analysis, name: &str, found: &[&Declaration]) -> Option<String> {
        let known = |fqn: &String| found.iter().any(|d| self.fqn(d).as_ref() == Some(fqn));
        if let Some(x) = a.imports.get(name) { return Some(x.clone()); }
        std::iter::once(&a.pkg).chain(&a.wildcards).map(|p| qualified(p, name)).find(known)
    }

    /// The parameter or local variable a bare name on this line refers to: the closest
    /// binding above it with no other function in between.
    fn local(&self, file: &str, line: usize, name: &str) -> Option<Declaration> {
        let source = self.files.get(file)?;
        let body = &source.analysis.body;
        let v = |i: usize| body.get(i).map_or("", |t| t.v.as_str());
        let is_name = |i: usize| body[i].t == Kind::Id && body[i].v == name;
        // `x.name` is a member, not a local.
        let bare = |i: usize| i == 0 || !matches!(v(i - 1), "." | "?." | "::");
        let used = (0..body.len()).rfind(|&i| body[i].line == line && is_name(i) && bare(i))?;
        for i in (0..=used).rev() {
            if body[i].line < line && body[i].v == "fun" { return None; }
            if !is_name(i) || i == 0 { continue; }
            let before = v(i - 1);
            let binds = matches!(before, "val" | "var") || (matches!(before, "(" | ",") && v(i + 1) == ":") || (matches!(before, "{" | ",") && v(i + 1) == "->");
            // A property of a class is not a local: the declarations have it.
            if binds && !self.declarations.iter().any(|d| d.file == file && d.line == body[i].line && d.name == name) {
                let signature = source.text.split('\n').nth(body[i].line - 1).unwrap_or("").trim().to_string();
                return Some(Declaration { file: file.into(), line: body[i].line, signature, container: String::new(), name: name.into() });
            }
        }
        None
    }

    pub fn lookup(&self, file: &str, line: usize, name: &str) -> Symbol {
        if let Some(d) = self.local(file, line, name) {
            return Symbol { name: name.into(), here: false, declarations: vec![d], usages: vec![], total: 0, approximate: false };
        }
        let found: Vec<&Declaration> = self.declarations.iter().filter(|d| d.name == name).collect();
        let at = found.iter().find(|d| d.file == file && d.line == line).copied();
        let analysis = self.files.get(file).map(|s| &s.analysis);
        let (mut shown, mut approximate): (Vec<&Declaration>, bool) = (found.clone(), true);
        // A private declaration is only seen by its own file.
        let private = at.is_some_and(|d| d.signature.split(|c: char| !c.is_alphanumeric()).any(|w| w == "private"));
        if let Some(d) = at {
            shown = vec![d];
            approximate = !d.container.is_empty() && !private;
        } else if let Some(a) = analysis {
            if let Some(fqn) = self.visible(a, name, &found) {
                shown = found.iter().copied().filter(|d| self.fqn(d).as_ref() == Some(&fqn)).collect();
                // An import that matches nothing here is a library, or a member imported by name.
                approximate = false;
                if shown.is_empty() && a.imports.contains_key(name) {
                    let owner = fqn.rsplit('.').nth(1).unwrap_or("");
                    shown = found.iter().copied().filter(|d| d.container.ends_with(owner) && !d.container.is_empty()).collect();
                    approximate = !shown.is_empty();
                }
            }
        }
        shown.sort_by_key(|d| d.file != file);

        let mut usages: IndexSet<(String, usize)> = IndexSet::new();
        if let Some(d) = at {
            let fqn = self.fqn(d);
            for (path, source) in &self.files {
                if private && path != &d.file { continue; }
                let a = &source.analysis;
                // A top-level name is only used where it resolves to this very declaration.
                if let Some(fqn) = &fqn {
                    if path != &d.file && a.imports.values().all(|v| v != fqn) && self.visible(a, name, &found).as_ref() != Some(fqn) { continue; }
                }
                for t in a.body.iter().filter(|t| t.t == Kind::Id && t.v == name) {
                    if !found.iter().any(|x| x.file == *path && x.line == t.line) { usages.insert((path.clone(), t.line)); }
                }
            }
        }
        let total = usages.len();
        let usages = usages.into_iter().take(MAX_USAGES).map(|(file, line)| {
            let text = self.files[&file].text.split('\n').nth(line - 1).unwrap_or("").trim().to_string();
            Usage { file, line, text }
        }).collect();
        Symbol { name: name.into(), here: at.is_some(), declarations: shown.into_iter().cloned().collect(), usages, total, approximate }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index() -> Index {
        let src = |f: &str, t: &str| (f.to_string(), t.to_string());
        Index::from_sources(vec![
            src("a/Item.kt", "package app.domain\n\ndata class Item(val name: String)\n"),
            src("a/Repo.kt", "package app.domain\n\ninterface Repo {\n    fun add(item: Item)\n}\n"),
            src("b/Item.kt", "package app.other\n\nclass Item\n"),
            src("c/Add.kt", "package app.use\n\nimport app.domain.Item\nimport app.domain.Repo\nimport java.util.UUID\n\nclass Add(\n    private val repo: Repo,\n) {\n    fun run() = repo.add(Item(UUID.randomUUID().toString()))\n}\n"),
        ])
    }

    #[test]
    fn an_import_picks_the_right_namesake() {
        let s = index().lookup("c/Add.kt", 10, "Item");
        assert_eq!((s.here, s.approximate, s.declarations.len()), (false, false, 1));
        assert_eq!((s.declarations[0].file.as_str(), s.declarations[0].line), ("a/Item.kt", 3));
    }

    #[test]
    fn a_member_is_matched_by_name_and_says_so() {
        let s = index().lookup("c/Add.kt", 10, "add");
        assert!(s.approximate);
        assert_eq!((s.declarations[0].file.as_str(), s.declarations[0].line, s.declarations[0].container.as_str()), ("a/Repo.kt", 4, "Repo"));
    }

    #[test]
    fn a_constructor_property_has_its_own_line() {
        let s = index().lookup("c/Add.kt", 10, "repo");
        assert_eq!(s.declarations[0].line, 8);
    }

    #[test]
    fn on_a_declaration_the_usages_are_listed_without_namesakes() {
        let s = index().lookup("a/Item.kt", 3, "Item");
        assert!(s.here);
        let found: Vec<(&str, usize)> = s.usages.iter().map(|u| (u.file.as_str(), u.line)).collect();
        assert_eq!(found, [("a/Repo.kt", 4), ("c/Add.kt", 10)]);
    }

    #[test]
    fn a_parameter_wins_over_a_namesake_property() {
        let src = |f: &str, t: &str| (f.to_string(), t.to_string());
        let i = Index::from_sources(vec![
            src("Item.kt", "package p\n\nclass Item(val code: String)\n"),
            src("Scan.kt", "package p\n\nfun scan(code: String) {\n    look(code)\n    look(item.code)\n}\n"),
        ]);
        let local = i.lookup("Scan.kt", 4, "code");
        assert_eq!((local.declarations[0].file.as_str(), local.declarations[0].line), ("Scan.kt", 3));
        assert_eq!(i.lookup("Scan.kt", 5, "code").declarations[0].file, "Item.kt");
    }

    #[test]
    fn a_private_property_is_only_used_in_its_file() {
        let src = |f: &str, t: &str| (f.to_string(), t.to_string());
        let i = Index::from_sources(vec![
            src("A.kt", "package p\n\nclass A(private val repo: R) {\n    fun go() = repo.x()\n}\n"),
            src("B.kt", "package p\n\nclass B(private val repo: R) {\n    fun go() = repo.x()\n}\n"),
        ]);
        let s = i.lookup("A.kt", 3, "repo");
        assert!(!s.approximate);
        assert_eq!(s.usages.iter().map(|u| (u.file.as_str(), u.line)).collect::<Vec<_>>(), [("A.kt", 4)]);
    }

    #[test]
    fn a_library_name_has_no_declaration() {
        let s = index().lookup("c/Add.kt", 10, "UUID");
        assert!(s.declarations.is_empty());
    }
}
