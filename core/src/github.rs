//! Reads GitHub pull requests through the `gh` CLI, so archdiff never handles a token.
//! Read-only: nothing here writes to GitHub (port of src/github.js).
use crate::git::{git, git_raw};
use regex::Regex;
use serde_json::{json, Value};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::LazyLock;

const QUERY: &str = "query($owner:String!,$name:String!,$number:Int!,$threads:String,$comments:String,$reviews:String){
  viewer{login}
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    reviewThreads(first:100,after:$threads){pageInfo{hasNextPage endCursor} nodes{
      id isResolved isOutdated path line originalLine startLine diffSide subjectType
      comments(first:100){totalCount nodes{author{login} body createdAt url}}}}
    comments(first:100,after:$comments){pageInfo{hasNextPage endCursor} nodes{author{login} body createdAt url}}
    reviews(first:100,after:$reviews){pageInfo{hasNextPage endCursor} nodes{author{login} body createdAt url state}}
  }}}";

/// `gh_failed` tells a missing or refused `gh` from a wrong clone.
pub struct PrError { pub message: String, pub gh_failed: bool }
impl From<String> for PrError { fn from(message: String) -> Self { PrError { message, gh_failed: false } } }

pub fn gh(repo: &Path, args: &[&str]) -> Result<String, PrError> {
    let fail = |message: String| PrError { message, gh_failed: true };
    let out = Command::new("gh").args(args).current_dir(repo).env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1").stdin(Stdio::null()).output()
        .map_err(|_| fail("Il faut la CLI GitHub `gh` (https://cli.github.com), puis `gh auth login`.".into()))?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr).trim().lines().next().unwrap_or("échec").to_string();
        static DENIED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)resolve to a (Repository|PullRequest)|HTTP 40[134]|not found").unwrap());
        let hint = if DENIED.is_match(&why) { "\nLe compte `gh` actif a-t-il accès à ce dépôt ? Voir `gh auth status`, puis `gh auth switch`." } else { "" };
        return Err(fail(format!("gh : {why}{hint}")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}
fn gh_json(repo: &Path, args: &[&str]) -> Result<Value, PrError> {
    serde_json::from_str(&gh(repo, args)?).map_err(|e| PrError { message: format!("Réponse de gh illisible : {e}"), gh_failed: true })
}

/// Accepts `42`, `#42` or a pull request URL.
pub fn parse_pr(arg: &str) -> Result<String, String> {
    static NUM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^#?([0-9]+)$").unwrap());
    static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(https://[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+)(?:[/?#].*)?$").unwrap());
    let s = arg.trim();
    NUM.captures(s).or_else(|| URL.captures(s)).map(|m| m[1].to_string())
        .ok_or_else(|| format!("PR non reconnue : « {s} ». Donne un numéro (42) ou l'adresse de la PR."))
}

struct At { host: String, owner: String, name: String, number: u64 }
fn parse_url(url: &str) -> Result<At, String> {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^https://([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/([0-9]+)").unwrap());
    let m = RE.captures(url).ok_or_else(|| format!("Adresse de PR inattendue : {url}"))?;
    Ok(At { host: m[1].into(), owner: m[2].into(), name: m[3].into(), number: m[4].parse().map_err(|_| "numéro de PR trop grand".to_string())? })
}

fn comment(c: &Value) -> Value {
    let url = c["url"].as_str().filter(|u| u.starts_with("https://"));
    json!({ "author": c["author"]["login"].as_str().unwrap_or("ghost"), "body": c["body"], "at": c["createdAt"], "url": url })
}

fn fetch_threads(repo: &Path, at: &At) -> Result<(Value, Vec<Value>, Vec<Value>, Vec<Value>), PrError> {
    let lists = [("threads", "reviewThreads"), ("comments", "comments"), ("reviews", "reviews")];
    let mut out: [Vec<Value>; 3] = Default::default();
    let mut cursor: [Option<String>; 3] = Default::default();
    let mut done = [false; 3];
    let mut viewer = Value::Null;
    while done.contains(&false) {
        let number = format!("number={}", at.number);
        let (query, owner, name) = (format!("query={QUERY}"), format!("owner={}", at.owner), format!("name={}", at.name));
        let mut args = vec!["api".to_string(), "graphql".into(), "--hostname".into(), at.host.clone(), "-f".into(), query, "-f".into(), owner, "-f".into(), name, "-F".into(), number];
        for (k, c) in lists.iter().zip(&cursor) { if let Some(c) = c { args.push("-f".into()); args.push(format!("{}={c}", k.0)); } }
        let data = gh_json(repo, &args.iter().map(String::as_str).collect::<Vec<_>>())?["data"].take();
        let pr = &data["repository"]["pullRequest"];
        viewer = data["viewer"]["login"].clone();
        for (i, (_, field)) in lists.iter().enumerate() {
            if done[i] { continue; }
            let page = &pr[*field];
            out[i].extend(page["nodes"].as_array().cloned().unwrap_or_default());
            if page["pageInfo"]["hasNextPage"] == true { cursor[i] = page["pageInfo"]["endCursor"].as_str().map(String::from); } else { done[i] = true; }
        }
    }
    let [t, c, r] = out;
    Ok((viewer, t, c, r))
}

/// `prefix`: position of --repo inside the Git repository, since GitHub paths start at its root.
fn shape(info: &Value, raw: (Value, Vec<Value>, Vec<Value>, Vec<Value>), prefix: &str) -> Value {
    let (viewer, threads, comments, reviews) = raw;
    let threads: Vec<Value> = threads.iter().filter_map(|t| {
        let nodes = t["comments"]["nodes"].as_array().filter(|n| !n.is_empty())?;
        let path = t["path"].as_str().unwrap_or("");
        let outdated = t["isOutdated"] == true;
        Some(json!({
            "id": t["id"], "path": path.strip_prefix(prefix).unwrap_or(path),
            // An outdated thread points into an older version: its line means nothing in this diff.
            "line": if t["subjectType"] == "FILE" || outdated { Value::Null } else { t["line"].clone() },
            "startLine": if outdated { Value::Null } else { t["startLine"].clone() },
            "originalLine": t["originalLine"], "side": if t["diffSide"] == "LEFT" { "old" } else { "new" },
            "resolved": t["isResolved"], "outdated": t["isOutdated"],
            "comments": nodes.iter().map(comment).collect::<Vec<_>>(),
            "missing": t["comments"]["totalCount"].as_i64().unwrap_or(0) - nodes.len() as i64,
        }))
    }).collect();
    let mut talk: Vec<Value> = comments.iter().map(comment).collect();
    talk.extend(reviews.iter().filter(|r| !r["body"].as_str().unwrap_or("").trim().is_empty() && r["state"] != "PENDING").map(|r| { let mut c = comment(r); c["review"] = r["state"].clone(); c }));
    talk.sort_by(|a, b| a["at"].as_str().cmp(&b["at"].as_str()));
    json!({ "number": info["number"], "url": info["url"], "title": info["title"], "author": info["author"]["login"].as_str().unwrap_or("ghost"),
        "state": info["state"], "base": info["baseRefName"], "head": info["headRefName"], "viewer": viewer, "threads": threads, "talk": talk })
}

fn has_commit(repo: &Path, oid: &str) -> bool { git_raw(repo, &["cat-file", "-e", &format!("{oid}^{{commit}}")], None).is_ok() }

/// `owner/name` of every remote, lowercased, with the remote's name. SSH aliases hide the real host.
pub fn remote_slugs(repo: &Path) -> Vec<(String, String)> {
    static TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[^/:\s]+/[^/:\s]+$").unwrap());
    static NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^remote\.(.*)\.url ").unwrap());
    let remotes = git(repo, &["config", "--get-regexp", r"^remote\..*\.url$"]).unwrap_or_default();
    remotes.lines().filter_map(|l| {
        let url = l.trim().to_lowercase();
        let url = url.strip_suffix('/').unwrap_or(&url);
        let url = url.strip_suffix(".git").unwrap_or(url);
        Some((TAIL.find(url)?.as_str().to_string(), NAME.captures(l)?[1].to_string()))
    }).collect()
}

/// Downloads the PR's commits when missing. No branch, tag or tracking ref is touched.
fn ensure_commits(repo: &Path, base: &str, head: &str, base_ref: &str, at: &At) -> Result<(), String> {
    if has_commit(repo, base) && has_commit(repo, head) { return Ok(()); }
    let slug = format!("{}/{}", at.owner, at.name).to_lowercase();
    let remote = remote_slugs(repo).into_iter().find(|r| r.0 == slug).map(|r| r.1)
        .ok_or_else(|| format!("Ce dépôt n'a pas de remote vers {}/{}. Lance archdiff depuis un clone de ce dépôt, ou utilise --repo.", at.owner, at.name))?;
    git(repo, &["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--refmap=", &remote, &format!("refs/pull/{}/head", at.number), &format!("refs/heads/{base_ref}")])
        .map_err(|e| format!("Impossible de récupérer la PR {} depuis {remote} : {e}", at.number))?;
    if !has_commit(repo, head) || !has_commit(repo, base) { return Err(format!("Commits de la PR {} introuvables après git fetch.", at.number)); }
    Ok(())
}

/// (from, to, the pull request with its comments)
pub fn load_pr(repo: &Path, arg: &str) -> Result<(String, String, Value), PrError> {
    let id = parse_pr(arg)?;
    let info = gh_json(repo, &["pr", "view", &id, "--json", "number,url,title,state,author,baseRefName,baseRefOid,headRefName,headRefOid"])?;
    let at = parse_url(info["url"].as_str().unwrap_or(""))?;
    let oid = |k: &str| info[k].as_str().filter(|o| o.len() >= 7 && o.bytes().all(|b| b.is_ascii_hexdigit())).map(String::from).ok_or_else(|| PrError::from(format!("{k} absent de la réponse de gh")));
    let (base, head) = (oid("baseRefOid")?, oid("headRefOid")?);
    ensure_commits(repo, &base, &head, info["baseRefName"].as_str().unwrap_or(""), &at)?;
    let prefix = git(repo, &["rev-parse", "--show-prefix"])?.trim().to_string();
    let pr = shape(&info, fetch_threads(repo, &at)?, &prefix);
    Ok((base, head, pr))
}
