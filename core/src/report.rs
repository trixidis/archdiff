//! Text and Markdown reports (port of src/report.js).
use crate::app::Diff;
use crate::graph::{EdgeDiff, NodeDiff};
use crate::triage::{FileTriage, Triage};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use std::sync::LazyLock;

static ID_CHARS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^A-Za-z0-9_]").unwrap());
const MARKER: &str = "<!-- archdiff-report -->";
fn esc(s: &str) -> String { s.replace('|', "\\|").replace('<', "&lt;") }
fn mid(id: &str) -> String { format!("n_{}", ID_CHARS.replace_all(id, "_")) }
fn status_fr(s: &str) -> &str { match s { "added" => "nouveau", "removed" => "supprimé", "changed" => "modifié", x => x } }
fn mem_fr(s: &str) -> &str { match s { "added" => "ajouté", "removed" => "supprimé", "signature" => "signature", _ => "code modifié" } }
fn s_(n: usize) -> &'static str { if n > 1 { "s" } else { "" } }
fn basenames(e: &EdgeDiff) -> Vec<String> { e.refs.iter().map(|r| r.file.rsplit('/').next().unwrap().to_string()).collect::<IndexSet<_>>().into_iter().take(3).collect() }

fn mermaid(d: &Diff) -> String {
    let viol: IndexSet<&str> = d.violations.iter().map(|v| v.edge.as_str()).collect();
    let edges: Vec<&EdgeDiff> = d.edges.values().filter(|e| e.status != "unchanged" || viol.contains(e.id.as_str())).collect();
    let mut ids: IndexSet<&str> = d.nodes.values().filter(|n| n.status != "unchanged").map(|n| n.id.as_str()).collect();
    for e in &edges { ids.insert(&e.from); ids.insert(&e.to); }
    if ids.is_empty() { return String::new(); }
    if ids.len() > 45 { return format!("_Schéma omis : {} modules touchés, ouvre la page interactive._\n", ids.len()); }
    let mut layers: IndexMap<&str, Vec<&NodeDiff>> = IndexMap::new();
    for id in ids { layers.entry(&d.nodes[id].layer).or_default().push(&d.nodes[id]); }
    let mut m = String::from("```mermaid\nflowchart TB\n");
    for (layer, ns) in layers {
        let lid = mid(&format!("L_{layer}"));
        m += &format!("  subgraph {lid}[\"{layer}\"]\n");
        for n in ns {
            let counts = match n.review.as_ref().map(|r| &r.counts) { Some(c) if c.added + c.modified + c.removed > 0 => format!("<br/><small>+{} ~{} −{}</small>", c.added, c.modified, c.removed), _ => String::new() };
            let api = match &n.api { Some(a) if a.breaking > 0 => "<br/><b>API ⚠</b>", Some(_) => "<br/>API +", None => "" };
            m += &format!("    {}[\"{}{counts}{api}\"]:::{}\n", mid(&n.id), n.id, n.status);
        }
        m += "  end\n";
        m += &format!("  style {lid} fill:#fbfaf7,stroke:#c9c4b8,color:#5d5a53\n");
    }
    let mut styles = vec![];
    for (i, e) in edges.iter().enumerate() {
        let is_viol = viol.contains(e.id.as_str());
        m += &format!("  {} {}{} {}\n", mid(&e.from), if e.status == "removed" { "-.->" } else if is_viol { "==>" } else { "-->" }, if is_viol { "|\"⚠\"|" } else { "" }, mid(&e.to));
        if is_viol { styles.push(format!("  linkStyle {i} stroke:#d1361f,stroke-width:3px")); }
        else if e.status == "added" { styles.push(format!("  linkStyle {i} stroke:#1f8a4c,stroke-width:2px")); }
        else if e.status == "removed" { styles.push(format!("  linkStyle {i} stroke:#c2392b")); }
    }
    if !styles.is_empty() { m += &(styles.join("\n") + "\n"); }
    m += "  classDef added fill:#e3f4ea,stroke:#1f8a4c,color:#1d1c1a\n";
    m += "  classDef removed fill:#fbe6e3,stroke:#c2392b,stroke-dasharray:5 4,color:#1d1c1a\n";
    m += "  classDef changed fill:#fdf1dc,stroke:#b7791f,color:#1d1c1a\n";
    m += "  classDef unchanged fill:#f4f3ef,stroke:#b9b4a8,color:#1d1c1a\n";
    m + "```\n"
}

pub fn report_markdown(d: &Diff, link: Option<&str>) -> String {
    let s = &d.stats;
    let (new_v, old_v): (Vec<_>, Vec<_>) = d.violations.iter().partition(|v| v.new);
    let changed: Vec<&NodeDiff> = d.nodes.values().filter(|n| n.review.as_ref().is_some_and(|r| !r.files.is_empty())).collect();
    let lines = |n: &NodeDiff| n.review.as_ref().unwrap().files.iter().fold((0, 0), |t, f| (t.0 + f.added.unwrap_or(0), t.1 + f.removed.unwrap_or(0)));
    let (la, lr) = changed.iter().fold((0, 0), |t, n| (t.0 + lines(n).0, t.1 + lines(n).1));
    let mut md = format!("{MARKER}\n## Architecture de la PR\n\n");
    let mode = if d.mode == "gradle" { "modules Gradle".to_string() } else { format!("racine `{}`", d.root) };
    md += &format!("`{}` → `{}` · {mode}\n\n", d.from_info.label, d.to_info.label);
    let verdict = if !new_v.is_empty() { format!("**{0} nouvelle{1} violation{1} des règles d'architecture**", new_v.len(), s_(new_v.len())) }
        else if s.edges_added + s.edges_removed + s.nodes_added + s.nodes_removed > 0 { "Pas de nouvelle violation, mais l'architecture bouge".into() }
        else { "Pas de changement d'architecture".into() };
    md += &format!("{} {verdict}\n\n", if !new_v.is_empty() { "🔴" } else if s.edges_added + s.nodes_added > 0 { "🟡" } else { "🟢" });
    md += "| Modules | Dépendances | Code |\n|---|---|---|\n";
    md += &format!("| +{} −{} ~{} | +{} −{} | {} module{}, +{la} −{lr} lignes |\n\n", s.nodes_added, s.nodes_removed, s.nodes_changed, s.edges_added, s.edges_removed, changed.len(), s_(changed.len()));
    if let Some(l) = link { md += &format!("👉 **[Ouvrir la vue interactive]({l})** (diagramme, revue par classe, diff)\n\n"); }
    if matches!(d.rules_change, Some("modified" | "removed")) { md += "**Cette PR modifie les règles d'archdiff** (`.archdiff/rules.json`). Celles de la base ont été appliquées.\n\n"; }
    md += &(triage_markdown(&d.triage) + "\n");

    if !new_v.is_empty() {
        md += "### Nouvelles violations\n\n| Dépendance | Règle | Pourquoi | Vient de |\n|---|---|---|---|\n";
        for v in &new_v {
            let files = d.edges.get(&v.edge).map(|e| basenames(e).iter().map(|f| format!("`{f}`")).collect::<Vec<_>>().join(", ")).unwrap_or_default();
            md += &format!("| `{}` | {} | {} | {files} |\n", esc(&v.edge.replacen("->", " → ", 1)), esc(&v.rule), esc(&v.why));
        }
        md += "\n";
    }

    let mut api_mods: Vec<&NodeDiff> = d.nodes.values().filter(|n| n.api.as_ref().is_some_and(|a| !a.leaf)).collect();
    api_mods.sort_by_key(|n| { let a = n.api.as_ref().unwrap(); (std::cmp::Reverse(a.breaking), std::cmp::Reverse(a.transitive.len())) });
    if !api_mods.is_empty() {
        md += "### API publique\n\n| Module | Changement | Utilisé par | Importent ce qui change |\n|---|---|---|---|\n";
        for n in &api_mods {
            let a = n.api.as_ref().unwrap();
            let users: Vec<&String> = a.users.keys().collect();
            let breaking = if a.breaking > 0 { format!("🔴 {} cassant{}", a.breaking, s_(a.breaking)) } else { String::new() };
            let additive = if a.additive > 0 { format!("🟢 {} ajout{}", a.additive, s_(a.additive)) } else { String::new() };
            let sep = if a.breaking > 0 && a.additive > 0 { ", " } else { "" };
            let indirect = if a.transitive.len() > a.dependents.len() { format!(" ({} en indirect)", a.transitive.len()) } else { String::new() };
            let who = if users.is_empty() { "—".into() } else {
                users.iter().take(6).map(|u| format!("`{u}`")).collect::<Vec<_>>().join(", ") + &if users.len() > 6 { format!(" et {} autres", users.len() - 6) } else { String::new() }
            };
            md += &format!("| `{}` | {breaking}{sep}{additive} | {} module{}{indirect} | {who} |\n", n.id, a.dependents.len(), s_(a.dependents.len()));
        }
        md += "\n";
        for n in api_mods.iter().filter(|n| n.api.as_ref().unwrap().breaking > 0) {
            md += &format!("<details><summary>Changements cassants de <code>{}</code></summary>\n\n```diff\n", n.id);
            for i in n.review.as_ref().unwrap().api.iter().filter(|x| x.breaking) {
                if let Some(x) = &i.signature_before { md += &format!("- {x}\n"); }
                if let Some(x) = &i.signature { md += &format!("+ {x}\n"); }
            }
            md += "```\n\n</details>\n\n";
        }
    }
    let diagram = mermaid(d);
    if !diagram.is_empty() { md += &format!("### Ce qui bouge\n\n{diagram}\n"); }

    let by = |st: &str| d.edges.values().filter(|e| e.status == st).collect::<Vec<_>>();
    let (added, removed) = (by("added"), by("removed"));
    if !added.is_empty() || !removed.is_empty() {
        md += &format!("<details><summary>Dépendances : +{} −{}</summary>\n\n", added.len(), removed.len());
        for e in added { md += &format!("- ➕ `{} → {}` ({})\n", e.from, e.to, basenames(e).join(", ")); }
        for e in removed { md += &format!("- ➖ `{} → {}`\n", e.from, e.to); }
        md += "\n</details>\n\n";
    }
    if !changed.is_empty() {
        md += "### Revue par module\n\n| Module | Statut | Membres | Lignes |\n|---|---|---|---|\n";
        for n in &changed {
            let c = &n.review.as_ref().unwrap().counts;
            let (la, lr) = lines(n);
            md += &format!("| `{}` | {} | +{} ~{} −{} | +{la} −{lr} |\n", n.id, status_fr(n.status), c.added, c.modified, c.removed);
        }
        md += "\n";
        for n in &changed {
            let r = n.review.as_ref().unwrap();
            if r.classes.is_empty() { continue; }
            md += &format!("<details><summary><code>{}</code></summary>\n\n", n.id);
            for cls in &r.classes {
                let is_file = cls.kind == "file";
                let name = if is_file { cls.file.rsplit('/').next().unwrap() } else { &cls.name };
                let status = if cls.status != "changed" { format!(" ({})", status_fr(cls.status)) } else { String::new() };
                md += &format!("**{} `{name}`**{status}\n\n", if is_file { "Fichier" } else { &cls.kind });
                if let Some(b) = &cls.signature_before { md += &format!("```diff\n- {b}\n+ {}\n```\n", cls.signature); }
                for m in cls.members.iter().filter(|x| x.status != "unchanged") {
                    md += &format!("- {} : `{}`", mem_fr(m.status), m.signature);
                    if let Some(b) = &m.signature_before { md += &format!(" (avant : `{b}`)"); }
                    md += "\n";
                }
                md += "\n";
            }
            md += "</details>\n\n";
        }
    }
    if !old_v.is_empty() { md += &format!("<sub>{0} violation{1} déjà présente{1} avant cette PR (cycles compris).</sub>\n\n", old_v.len(), s_(old_v.len())); }
    md + "<sub>Généré par [archdiff](https://github.com/trixidis/archdiff).</sub>\n"
}

// ---------- triage ----------
fn line_count(f: &FileTriage) -> String { if f.binary { "binaire".into() } else { format!("+{} −{}", f.added, f.removed) } }
pub fn headline(t: &Triage) -> String {
    let s = &t.summary;
    if s.total.files == 0 { return "Aucun fichier modifié.".into(); }
    let pct = if s.total.lines > 0 { (100.0 * s.read.lines as f64 / s.total.lines as f64).round() } else { 0.0 };
    format!("{} lignes à lire sur {} ({pct} %)", s.read.lines, s.total.lines)
}
fn by_level<'a>(t: &'a Triage, l: &str) -> Vec<&'a FileTriage> { t.files.iter().filter(|f| f.level == l).collect() }
/// Mechanical files, grouped by what proves them harmless.
fn groups<'a>(files: Vec<&'a FileTriage>) -> IndexMap<&'a str, Vec<&'a FileTriage>> {
    let mut m: IndexMap<&str, Vec<&FileTriage>> = IndexMap::new();
    for f in files { m.entry(f.group.as_deref().unwrap_or("")).or_default().push(f); }
    m
}

pub fn triage_text(d: &Diff) -> String {
    let t = &d.triage;
    let mut out = format!("{}  {} → {}\n{}\n", d.repo_name, d.from_info.label, d.to_info.label, headline(t));
    for (l, title) in [("read", "À LIRE"), ("skim", "À SURVOLER")] {
        let fs = by_level(t, l);
        if fs.is_empty() { continue; }
        out += &format!("\n{title} ({})\n", fs.len());
        for f in fs {
            out += &format!("  {}  {}\n", f.path, line_count(f));
            for r in &f.reasons { out += &format!("      {} {}\n", if r.level == "strong" { "!" } else { "·" }, r.text.replace('`', "")); }
        }
    }
    let mech = by_level(t, "mechanical");
    if !mech.is_empty() {
        out += &format!("\nMÉCANIQUE ({})\n", mech.len());
        for (g, fs) in groups(mech) { out += &format!("  {} : {}\n", g.replace('`', ""), fs.len()); }
    }
    out
}

pub fn triage_markdown(t: &Triage) -> String {
    static NL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\r?\n").unwrap());
    let cell = |s: &str| NL.replace_all(&s.replace('|', "\\|"), " ").into_owned();
    let s = &t.summary;
    let mut md = format!("### {} à lire · {} à survoler · {} mécaniques\n\n{}\n", s.read.files, s.skim.files, s.mechanical.files, headline(t));
    let table = |fs: Vec<&FileTriage>| format!("\n| Fichier | Lignes | Pourquoi |\n|---|---|---|\n{}\n", fs.iter().map(|f| format!("| `{}` | {} | {} |", cell(&f.path), line_count(f), f.reasons.iter().map(|r| cell(&r.text)).collect::<Vec<_>>().join("<br>"))).collect::<Vec<_>>().join("\n"));
    if s.read.files > 0 { md += &table(by_level(t, "read")); }
    if s.skim.files > 0 { md += &format!("\n<details><summary>À survoler ({})</summary>\n{}\n</details>\n", s.skim.files, table(by_level(t, "skim"))); }
    if s.mechanical.files > 0 {
        let list = groups(by_level(t, "mechanical")).into_iter().map(|(g, fs)| format!("- {g} ({})\n{}", fs.len(), fs.iter().map(|f| format!("  - `{}`", f.path)).collect::<Vec<_>>().join("\n"))).collect::<Vec<_>>().join("\n");
        md += &format!("\n<details><summary>Mécanique ({})</summary>\n\n{list}\n\n</details>\n", s.mechanical.files);
    }
    md
}
