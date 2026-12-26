//! Running Git, and every file touched between two revisions (port of src/changes.js).
use regex::Regex;
use serde::Serialize;
use sha1::{Digest, Sha1};
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::LazyLock;

pub const WORKTREE: &str = "WORKTREE";
const MAX_UNTRACKED: u64 = 1024 * 1024;

/// Raw output; Err carries the first line of stderr.
pub fn git_raw(repo: &Path, args: &[&str], input: Option<String>) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo).args(args).stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() });
    let mut child = cmd.spawn().map_err(|e| format!("git : {e}"))?;
    // Written from a thread: git answers while we are still writing.
    let writer = input.map(|text| { let mut pipe = child.stdin.take().unwrap(); std::thread::spawn(move || pipe.write_all(text.as_bytes())) });
    let out = child.wait_with_output().map_err(|e| format!("git : {e}"))?;
    if let Some(w) = writer { let _ = w.join(); }
    if !out.status.success() {
        return Err(format!("git {} : {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim().lines().next().unwrap_or("échec")));
    }
    Ok(out.stdout)
}
pub fn git(repo: &Path, args: &[&str]) -> Result<String, String> { git_raw(repo, args, None).map(|o| String::from_utf8_lossy(&o).into_owned()) }
pub fn git_line(repo: &Path, args: &[&str]) -> Result<String, String> { git(repo, args).map(|s| s.trim().to_string()) }

/// The user's own diff settings must not change the format we parse.
fn git_diff(repo: &Path, args: &[&str]) -> Result<String, String> {
    let mut all = vec!["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false"];
    all.extend(args);
    git(repo, &all)
}

#[derive(Clone, Serialize)]
pub struct Line {
    pub t: char,
    pub s: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub o: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub n: Option<usize>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk { pub old_start: usize, pub new_start: usize, pub header: String, pub lines: Vec<Line> }

pub struct Change {
    pub path: String,
    pub old_path: Option<String>,
    pub status: char,
    pub binary: bool,
    pub hunks: Vec<Hunk>,
    pub added: usize,
    pub removed: usize,
    pub fingerprint: String,
}

static HUNK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@ ?(.*)$").unwrap());
static BINARY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^(Binary files .* differ|GIT binary patch)$").unwrap());
static HUNK_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)^@@ ").unwrap());

pub fn parse_patch(text: &str) -> (Vec<Hunk>, usize, usize) {
    let mut hunks: Vec<Hunk> = vec![];
    let (mut added, mut removed, mut o, mut n, mut o_left, mut n_left) = (0, 0, 0usize, 0usize, 0usize, 0usize);
    for l in text.split('\n') {
        // Counting the lines left tells a hunk header from a changed line that looks like one.
        if o_left == 0 && n_left == 0 {
            if let Some(h) = HUNK.captures(l) {
                let num = |i: usize, d: usize| h.get(i).map(|x| x.as_str().parse().unwrap_or(0)).unwrap_or(d);
                o = num(1, 0); n = num(3, 0); o_left = num(2, 1); n_left = num(4, 1);
                hunks.push(Hunk { old_start: o, new_start: n, header: h[5].trim().to_string(), lines: vec![] });
                continue;
            }
        }
        let Some(cur) = hunks.last_mut() else { continue };
        if o_left == 0 && n_left == 0 { continue; }
        let Some(t) = l.chars().next() else { continue };
        let rest = &l[t.len_utf8()..];
        let s = rest.strip_suffix('\r').unwrap_or(rest).to_string();
        match t {
            '+' => { cur.lines.push(Line { t, s, o: None, n: Some(n) }); n += 1; n_left = n_left.saturating_sub(1); added += 1; }
            '-' => { cur.lines.push(Line { t, s, o: Some(o), n: None }); o += 1; o_left = o_left.saturating_sub(1); removed += 1; }
            ' ' => { cur.lines.push(Line { t, s, o: Some(o), n: Some(n) }); o += 1; n += 1; o_left = o_left.saturating_sub(1); n_left = n_left.saturating_sub(1); }
            _ => {}
        }
    }
    (hunks, added, removed)
}

/// Splits the output before every `diff --git ` line.
fn split_patches(all: &str) -> Vec<&str> {
    let mut starts: Vec<usize> = all.match_indices("\ndiff --git ").map(|(i, _)| i + 1).collect();
    if all.starts_with("diff --git ") { starts.insert(0, 0); }
    starts.iter().enumerate().map(|(k, s)| &all[*s..*starts.get(k + 1).unwrap_or(&all.len())]).collect()
}

pub fn list_changes(repo: &Path, base: &str, to: &str) -> Result<Vec<Change>, String> {
    let range: Vec<&str> = if to == WORKTREE { vec![base] } else { vec![base, to] };
    let common = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--relative", "-M"];
    let run = |extra: &[&str]| { let mut a = common.to_vec(); a.extend(extra); a.extend(&range); a.push("--"); git_diff(repo, &a) };
    let names_out = run(&["--name-status", "-z"])?;
    let patch_out = run(&["-U3"])?;
    let patches = split_patches(&patch_out);
    let names: Vec<&str> = names_out.split('\0').collect();
    let mut out = vec![];
    let (mut i, mut pi) = (0, 0);
    while i + 1 < names.len() {
        let status = names[i].chars().next().unwrap_or('M'); i += 1;
        let first = names[i]; i += 1;
        let file = if status == 'R' || status == 'C' { let f = names[i]; i += 1; f } else { first };
        if status == 'U' { continue; } // unresolved conflict: git prints no patch for it
        let mut patch = patches.get(pi).copied().unwrap_or("").to_string(); pi += 1;
        if status == 'T' { patch.push_str(patches.get(pi).copied().unwrap_or("")); pi += 1; } // delete + create
        let head = HUNK_START.find(&patch).map(|m| &patch[..m.start()]).unwrap_or(&patch);
        let binary = BINARY.is_match(head);
        let (hunks, added, removed) = parse_patch(&patch);
        out.push(Change { path: file.into(), old_path: (status != 'A').then(|| first.to_string()), status: if status == 'C' { 'A' } else { status }, binary, hunks, added, removed, fingerprint: String::new() });
    }
    if to == WORKTREE {
        for f in git(repo, &["ls-files", "-z", "--others", "--exclude-standard"])?.split('\0').filter(|f| !f.is_empty()) {
            let p = repo.join(f);
            let Ok(st) = std::fs::symlink_metadata(&p) else { continue };
            if !st.is_file() { continue; }
            let buf = if st.len() > MAX_UNTRACKED { None } else { std::fs::read(&p).ok() };
            let binary = buf.as_ref().is_none_or(|b| b.contains(&0));
            let lines: Vec<Line> = match &buf {
                Some(b) if !binary => { let s = String::from_utf8_lossy(b); s.strip_suffix('\n').unwrap_or(&s).split('\n').enumerate().map(|(k, x)| Line { t: '+', s: x.strip_suffix('\r').unwrap_or(x).into(), o: None, n: Some(k + 1) }).collect() }
                _ => vec![],
            };
            let added = lines.len();
            let hunks = if lines.is_empty() { vec![] } else { vec![Hunk { old_start: 0, new_start: 1, header: String::new(), lines }] };
            out.push(Change { path: f.into(), old_path: None, status: 'A', binary, hunks, added, removed: 0, fingerprint: String::new() });
        }
    }
    for c in &mut out {
        // Changed lines only: a rebase that merely shifts line numbers keeps the "read" mark.
        let mut h = Sha1::new();
        h.update(format!("{}\0{}\0{}\0", c.status, c.old_path.as_deref().unwrap_or("null"), c.path));
        for l in c.hunks.iter().flat_map(|k| &k.lines).filter(|l| l.t != ' ') { h.update(format!("{}{}\n", l.t, l.s)); }
        // Binary content is not in the patch, so identify it by its bytes.
        if c.binary && c.status != 'D' {
            if to == WORKTREE { h.update(std::fs::read(repo.join(&c.path)).map_err(|e| e.to_string())?); }
            else { h.update(git(repo, &["rev-parse", &format!("{to}:./{}", c.path)])?); }
        }
        c.fingerprint = h.finalize().iter().take(6).map(|b| format!("{b:02x}")).collect();
    }
    Ok(out)
}
