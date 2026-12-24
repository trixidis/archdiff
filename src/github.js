// Reads a GitHub pull request through the `gh` CLI, so archdiff never handles a token.
// Read-only: nothing here writes to GitHub.
'use strict';
const { execFileSync } = require('child_process');

const COMMENT = 'author{login} body createdAt url';
const QUERY = `query($owner:String!,$name:String!,$number:Int!,$threads:String,$comments:String,$reviews:String){
  viewer{login}
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    reviewThreads(first:100,after:$threads){pageInfo{hasNextPage endCursor} nodes{
      id isResolved isOutdated path line originalLine startLine diffSide subjectType
      comments(first:100){totalCount nodes{${COMMENT}}}}}
    comments(first:100,after:$comments){pageInfo{hasNextPage endCursor} nodes{${COMMENT}}}
    reviews(first:100,after:$reviews){pageInfo{hasNextPage endCursor} nodes{${COMMENT} state}}
  }}}`;

function gh(repo, args) {
  try {
    return execFileSync('gh', args, { cwd: repo, encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
  } catch (e) {
    if (e.code === 'ENOENT') throw Object.assign(new Error('Il faut la CLI GitHub `gh` (https://cli.github.com), puis `gh auth login`.'), { gh: true });
    const why = String(e.stderr || e.message).trim().split('\n')[0];
    const hint = /resolve to a (Repository|PullRequest)|HTTP 40[134]|not found/i.test(why) ? '\nLe compte `gh` actif a-t-il accès à ce dépôt ? Voir `gh auth status`, puis `gh auth switch`.' : '';
    throw Object.assign(new Error(`gh : ${why}${hint}`), { gh: true });
  }
}

/** Accepts `42`, `#42` or a pull request URL. */
function parsePr(arg) {
  const s = String(arg ?? '').trim();
  const n = /^#?(\d+)$/.exec(s);
  if (n) return n[1];
  const u = /^(https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:[/?#].*)?$/.exec(s);
  if (u) return u[1];
  throw new Error(`PR non reconnue : « ${s} ». Donne un numéro (42) ou l'adresse de la PR.`);
}

function parseUrl(url) {
  const m = /^https:\/\/([\w.-]+)\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
  if (!m) throw new Error(`Adresse de PR inattendue : ${url}`);
  return { host: m[1], owner: m[2], name: m[3], number: Number(m[4]) };
}

function fetchThreads(repo, { host, owner, name, number }) {
  const out = { viewer: null, threads: [], comments: [], reviews: [] };
  const conn = { threads: 'reviewThreads', comments: 'comments', reviews: 'reviews' };
  const cursor = {}, done = {};
  do {
    const args = ['api', 'graphql', '--hostname', host, '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
    for (const [k, v] of Object.entries(cursor)) args.push('-f', `${k}=${v}`);
    const { data } = JSON.parse(gh(repo, args));
    const pr = data.repository.pullRequest;
    out.viewer = data.viewer.login;
    for (const k of Object.keys(conn)) {
      if (done[k]) continue; // this list ended on an earlier page
      const page = pr[conn[k]];
      out[k].push(...page.nodes);
      if (page.pageInfo.hasNextPage) cursor[k] = page.pageInfo.endCursor; else done[k] = true;
    }
  } while (Object.keys(done).length < 3);
  return out;
}

const comment = c => ({ author: c.author ? c.author.login : 'ghost', body: c.body, at: c.createdAt, url: /^https:\/\//.test(c.url) ? c.url : null });

/** `prefix`: position of --repo inside the Git repository, since GitHub paths start at its root. */
function shape(info, raw, prefix = '') {
  const threads = raw.threads.filter(t => t.comments.nodes.length).map(t => ({
    id: t.id,
    path: t.path.startsWith(prefix) ? t.path.slice(prefix.length) : t.path,
    // An outdated thread points into an older version: its line means nothing in this diff.
    line: t.subjectType === 'FILE' || t.isOutdated ? null : t.line,
    startLine: t.isOutdated ? null : t.startLine,
    originalLine: t.originalLine,
    side: t.diffSide === 'LEFT' ? 'old' : 'new',
    resolved: t.isResolved, outdated: t.isOutdated,
    comments: t.comments.nodes.map(comment), missing: t.comments.totalCount - t.comments.nodes.length,
  }));
  const talk = [...raw.comments.map(comment), ...raw.reviews.filter(r => r.body.trim() && r.state !== 'PENDING').map(r => ({ ...comment(r), review: r.state }))]
    .sort((a, b) => (a.at < b.at ? -1 : 1));
  return { number: info.number, url: info.url, title: info.title, author: info.author?.login || 'ghost', state: info.state, base: info.baseRefName, head: info.headRefName, viewer: raw.viewer, threads, talk };
}

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const hasCommit = (repo, oid) => { try { git(repo, ['cat-file', '-e', `${oid}^{commit}`]); return true; } catch { return false; } };

/** Downloads the PR's commits when missing. No branch, tag or tracking ref is touched. */
function ensureCommits(repo, info, { owner, name, number }) {
  if (hasCommit(repo, info.baseRefOid) && hasCommit(repo, info.headRefOid)) return;
  const slug = `${owner}/${name}`.toLowerCase();
  let remotes = '';
  try { remotes = git(repo, ['config', '--get-regexp', '^remote\\..*\\.url$']); } catch { /* no remote */ }
  // Compare owner/name only: SSH aliases (git@github-perso:…) hide the real host.
  const line = remotes.split('\n').find(l => l.trim().toLowerCase().replace(/\/$/, '').replace(/\.git$/, '').match(/[^/:\s]+\/[^/:\s]+$/)?.[0] === slug);
  if (!line) throw new Error(`Ce dépôt n'a pas de remote vers ${owner}/${name}. Lance archdiff depuis un clone de ce dépôt, ou utilise --repo.`);
  const remote = /^remote\.(.*)\.url /.exec(line)[1];
  try { git(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, `refs/pull/${number}/head`, `refs/heads/${info.baseRefName}`]); }
  catch (e) { throw new Error(`Impossible de récupérer la PR ${number} depuis ${remote} : ${String(e.stderr || e.message).trim().split('\n')[0]}`); }
  if (!hasCommit(repo, info.headRefOid) || !hasCommit(repo, info.baseRefOid)) throw new Error(`Commits de la PR ${number} introuvables après git fetch.`);
}

/** @returns {{ from, to, pr }} revisions to compare, and the PR with its comments */
function loadPr(repo, arg) {
  const info = JSON.parse(gh(repo, ['pr', 'view', parsePr(arg), '--json', 'number,url,title,state,author,baseRefName,baseRefOid,headRefName,headRefOid']));
  const at = parseUrl(info.url);
  ensureCommits(repo, info, at);
  const prefix = git(repo, ['rev-parse', '--show-prefix']).trim();
  return { from: info.baseRefOid, to: info.headRefOid, pr: shape(info, fetchThreads(repo, at), prefix) };
}

module.exports = { loadPr, parsePr, shape, fetchThreads, parseUrl };
