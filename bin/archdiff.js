#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { extractGraph, diffGraphs, readKotlin, WORKTREE } = require('../src/graph');
const { listChanges } = require('../src/changes');
const { triage } = require('../src/triage');
const { loadPr, parsePr } = require('../src/github');
const { reportMarkdown, triageText, triageMarkdown } = require('../src/report');

const MAX_DIFF_LINES = 4000; // per file, in the page
const VIEWER = path.join(__dirname, '..', 'viewer', 'index.html');

const HELP = `archdiff — ce qu'il faut lire dans une PR, et ce qu'elle change à l'architecture

Usage:
  archdiff pr     [BASE | numéro]         revue de ta branche (ou de la PR n°) depuis son point de départ
  archdiff serve  [FROM] [TO] [options]   ouvre la review : tri des fichiers et diagramme (http://localhost:4747)
  archdiff triage [FROM] [TO] [--md|--json] fichiers à lire, à survoler, mécaniques, avec les raisons
  archdiff export [FROM] [TO] -o out.html exporte une page autonome (sans serveur)
  archdiff diff   [FROM] [TO] [--json]    résumé texte (ou JSON) du diff
  archdiff notes  [FROM] [TO] [--all]     commentaires ouverts, en Markdown (à donner à l'agent)
  archdiff report [FROM] [TO] [--out f]   rapport Markdown pour un commentaire de PR (avec schéma Mermaid)

FROM / TO : n'importe quelle révision Git. Par défaut FROM = point de départ de ta branche
(merge-base avec origin/main, master ou develop), TO = WORKTREE (fichiers sur disque).
La base comparée est toujours l'ancêtre commun de FROM et TO, comme dans une PR ; --direct compare tel quel.

PR GitHub : --pr 42 (ou son adresse) remplace FROM et TO dans toutes les commandes. Avec la CLI gh connectée,
ses commentaires sont affichés aussi. archdiff n'écrit rien sur GitHub.

Options:
  --pr N|URL      comparer une PR GitHub
  --direct        ne pas partir de l'ancêtre commun
  --repo DIR      dépôt à analyser (défaut : dossier courant)
  --by MODE       découpage : gradle (modules du settings.gradle) ou package (défaut : gradle si
                  le projet a plusieurs modules Gradle, sinon package)
  --depth N       profondeur des modules sous la racine (défaut : 2, implique --by package)
  --root PKG      package racine (défaut : préfixe commun détecté)
  --tests         inclure les sources de test
  --port N        port du serveur (défaut : 4747)
  --no-open       ne pas ouvrir le navigateur automatiquement
  --no-code       (export) ne pas inclure le code
  --link URL      (report) lien vers la page interactive ou l'artefact CI

Fichiers dans le dépôt analysé :
  .archdiff/state.json   positions des modules + commentaires (à versionner)
  .archdiff/rules.json   règles, ex. {"forbid":[{"from":"domain*","to":"ui*","why":"le domaine ne connaît pas l'UI"}]}
                         appliquées depuis la révision de base : une PR ne peut pas les assouplir
                         tri : {"triage":{"read":["*/billing/*"],"skim":["*/preview/*"],"generated":["*/generated/*"]}}
`;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--tests' || a === '--all' || a === '--no-open' || a === '--direct' || a === '--md' || a === '--no-code' || a === '-h' || a === '--help') opt[a.replace(/^-+/, '')] = true;
    else if (a.startsWith('--') || a === '-o') opt[a.replace(/^-+/, '')] = argv[++i];
    else pos.push(a);
  }
  return { pos, opt };
}

function stateDir(repo) { return path.join(repo, '.archdiff'); }
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function loadState(repo) {
  const s = readJson(path.join(stateDir(repo), 'state.json'), {});
  return { positions: s.positions || {}, ...(s.cpos ? { cpos: s.cpos } : {}), notes: s.notes || [] };
}
function saveState(repo, state) {
  fs.mkdirSync(stateDir(repo), { recursive: true });
  const clean = { positions: state.positions || {}, ...(state.cpos ? { cpos: state.cpos } : {}), notes: state.notes || [] };
  fs.writeFileSync(path.join(stateDir(repo), 'state.json'), JSON.stringify(clean, null, 2) + '\n');
}

function describeRev(repo, rev) {
  if (rev === WORKTREE) return { rev, label: 'fichiers locaux', subject: 'modifications non commitées' };
  try {
    const out = execFileSync('git', ['-C', repo, 'log', '-1', '--format=%h%x00%s', rev], { encoding: 'utf8' }).trim();
    const [hash, subject] = out.split('\0');
    return { rev, label: hash, subject };
  } catch { return { rev, label: rev, subject: '' }; }
}

function checkRev(repo, rev) {
  if (rev === WORKTREE) return;
  try { execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', rev + '^{commit}'], { stdio: 'ignore' }); }
  catch { throw new Error(`Révision introuvable : ${rev}`); }
}

const gitOut = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/** The branch a PR would target: origin/HEAD, else the first of origin/main, master, develop. */
function defaultBranch(repo) {
  try { return gitOut(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']); } catch {}
  for (const b of ['origin/main', 'origin/master', 'origin/develop', 'main', 'master', 'develop']) {
    try { gitOut(repo, ['rev-parse', '--verify', '--quiet', b + '^{commit}']); return b; } catch {}
  }
  return null;
}

/** Where the branch started: merge-base(base, head), so changes merged into main since don't show up. */
function branchStart(repo, base, head = 'HEAD') {
  base = base || defaultBranch(repo);
  if (!base) return 'HEAD~1';
  try { return gitOut(repo, ['merge-base', base, head === WORKTREE ? 'HEAD' : head]); } catch { return base; }
}

// Common ancestor of from and to (HEAD for the worktree); null when there is none.
function mergeBase(repo, from, to) {
  try { return gitOut(repo, ['merge-base', from, to === WORKTREE ? 'HEAD' : to]) || null; } catch { return null; }
}

const RULES_REL = '.archdiff/rules.json';

// { exists, text } for rules.json at a revision (disk for WORKTREE); absent file is not an error.
function readRulesText(repo, rev) {
  try {
    if (rev === WORKTREE) return { exists: true, text: fs.readFileSync(path.join(repo, RULES_REL), 'utf8') };
    return { exists: true, text: gitOut(repo, ['show', `${rev}:./${RULES_REL}`]) };
  } catch { return { exists: false, text: null }; }
}

function parseRules(text, where) {
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${RULES_REL} invalide (${where}) : ${e.message}`); }
}

// Rules come from the base so a PR cannot weaken them; fall back to TO, then to disk.
function loadRules(repo, base, to) {
  const b = readRulesText(repo, base), t = readRulesText(repo, to);
  const disk = readRulesText(repo, WORKTREE);
  const baseName = `révision ${base}`, toName = to === WORKTREE ? 'fichiers locaux' : `révision ${to}`;
  let rules = {};
  if (b.exists) rules = parseRules(b.text, baseName);
  else if (t.exists) rules = parseRules(t.text, toName);
  else if (disk.exists) rules = parseRules(disk.text, 'fichiers locaux');
  let rulesChange = null;
  if (!b.exists && t.exists) rulesChange = 'added';
  else if (b.exists && !t.exists) rulesChange = 'removed';
  else if (b.exists && t.exists) {
    let same = false;
    try { same = isDeepStrictEqual(JSON.parse(b.text), JSON.parse(t.text)); } catch { same = false; }
    rulesChange = same ? null : 'modified';
  }
  return { rules, rulesChange };
}

function compute(repo, from, to, opt) {
  checkRev(repo, from); checkRev(repo, to);
  let base = from, mergeBaseOf = null;
  if (!opt.direct) {
    const mb = mergeBase(repo, from, to);
    if (mb) {
      base = mb;
      if (mb !== gitOut(repo, ['rev-parse', from + '^{commit}'])) mergeBaseOf = from;
    }
  }
  const common = { repo, depth: Number(opt.depth || 2), root: opt.root, includeTests: !!opt.tests, by: opt.by || (opt.root || opt.depth ? 'package' : 'auto') };
  const before = readKotlin(repo, base), after = readKotlin(repo, to);
  const b = extractGraph({ ...common, rev: to, kotlin: after });
  const a = extractGraph({ ...common, rev: base, kotlin: before, root: common.root ?? b.root, by: b.mode });
  const { rules, rulesChange } = loadRules(repo, base, to);
  const d = diffGraphs(a, b, rules);
  // Uncommitted, state.json is the reviewer's own notes, not something to review.
  const changes = listChanges(repo, base, to).filter(c => to !== WORKTREE || c.path !== '.archdiff/state.json');
  // A PR that brings its own rules cannot use them to call its files generated.
  d.triage = triage({ changes, before, after, diff: d, config: rules.triage, trusted: rulesChange !== 'added' });
  // The triage holds each file's diff once; a module's review only gets the counts.
  const byPath = new Map(d.triage.files.map(f => [f.path, f]));
  const movedTo = new Map(d.triage.files.filter(f => f.oldPath).map(f => [f.oldPath, f.path]));
  for (const n of Object.values(d.nodes)) if (n.review) for (const f of n.review.files) {
    const t = byPath.get(f.file);
    if (t) Object.assign(f, { added: t.added, removed: t.removed });
    else if (movedTo.has(f.file)) f.movedTo = movedTo.get(f.file);
  }
  for (const f of d.triage.files) capHunks(f);
  d.fromInfo = describeRev(repo, base);
  d.toInfo = describeRev(repo, to);
  d.mergeBaseOf = mergeBaseOf;
  d.rulesChange = rulesChange;
  d.repoName = path.basename(path.resolve(repo));
  return d;
}

function capHunks(f) {
  let left = MAX_DIFF_LINES;
  const hunks = [];
  for (const h of f.hunks) {
    if (left <= 0) { f.truncated = true; break; }
    if (h.lines.length > left) f.truncated = true;
    hunks.push({ ...h, lines: h.lines.slice(0, left) });
    left -= h.lines.length;
  }
  f.hunks = hunks;
}

/** Without `gh`, a PR can still be compared: its commits are public to whoever can fetch. */
function prFromGit(repo, number) {
  const sha = gitOut(repo, ['ls-remote', 'origin', `refs/pull/${number}/head`]).split('\t')[0];
  if (!sha) throw new Error(`PR ${number} introuvable sur origin.`);
  gitOut(repo, ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--refmap=', 'origin', `refs/pull/${number}/head`]);
  return { from: branchStart(repo, null, sha), to: sha };
}

/** Revisions to compare: a pull request, or what the user typed. `run()` returns the full diff. */
function target(repo, pos, opt) {
  if (!('pr' in opt)) {
    const to = pos[1] || WORKTREE, from = pos[0] || branchStart(repo, null, to);
    return { label: `${from} → ${to}`, run: () => compute(repo, from, to, opt) };
  }
  if (pos.length) throw new Error('--pr choisit déjà les révisions : enlève FROM et TO.');
  const id = parsePr(opt.pr), number = Number(/\d+$/.exec(id)[0]);
  return {
    label: `PR ${number}`, number,
    // Asked again on every run: reloading the page shows new commits and comments.
    run: () => {
      let found, warning = null;
      try { found = loadPr(repo, id); }
      catch (e) {
        // Only when `gh` itself failed: any other error means this is the wrong clone.
        if (!e.gh || id !== String(number)) throw e;
        try { found = prFromGit(repo, number); } catch { throw e; }
        warning = e.message;
      }
      const d = compute(repo, found.from, found.to, opt);
      if (d.mergeBaseOf && found.pr) d.mergeBaseOf = found.pr.base;
      if (found.pr) d.pr = found.pr;
      if (warning) { d.prWarning = warning; console.error(`Commentaires de la PR non lus. ${warning}`); }
      return d;
    },
  };
}

function printSummary(d) {
  const s = d.stats;
  if (d.pr) console.log(`PR ${d.pr.number} : ${d.pr.title}`);
  console.log(`${d.repoName}  ${d.fromInfo.label} → ${d.toInfo.label}   (${d.mode === 'gradle' ? 'modules Gradle' : `racine ${d.root || '-'}, profondeur ${d.depth}`})`);
  if (d.mergeBaseOf) console.log(`base : ancêtre commun avec ${d.mergeBaseOf}`);
  if (d.rulesChange === 'modified' || d.rulesChange === 'removed')
    console.log(`ATTENTION : ${RULES_REL} a été ${d.rulesChange === 'removed' ? 'supprimé' : 'modifié'} dans cette révision ; les règles de la base ont été appliquées.`);
  console.log(`modules  +${s.nodesAdded}  -${s.nodesRemoved}  ~${s.nodesChanged}     dépendances  +${s.edgesAdded}  -${s.edgesRemoved}`);
  for (const n of Object.values(d.nodes)) if (n.status === 'added' || n.status === 'removed')
    console.log(`  ${n.status === 'added' ? '+' : '-'} module ${n.id}`);
  for (const n of Object.values(d.nodes)) if (n.status === 'changed')
    console.log(`  ~ module ${n.id}  (fichiers +${n.filesAdded.length} -${n.filesRemoved.length} ~${n.filesModified.length})`);
  for (const e of Object.values(d.edges)) if (e.status !== 'unchanged')
    console.log(`  ${e.status === 'added' ? '+' : '-'} ${e.from} → ${e.to}`);
  const t = d.triage.summary;
  console.log(`tri      ${t.read.files} à lire  ${t.skim.files} à survoler  ${t.mechanical.files} mécaniques   (détail : archdiff triage)`);
  for (const v of d.violations)
    console.log(`  ${v.new ? '!! NOUVEAU' : '!'} ${v.rule}: ${v.edge}${v.why ? ' — ' + v.why : ''}`);
}

const inline = s => (s.includes('`') ? `\`\` ${s} \`\`` : `\`${s}\``);

function notesMarkdown(repo, all, what) {
  const { notes } = loadState(repo);
  const list = notes.filter(n => (all || n.status !== 'resolved') && (!what.number || !n.pr || n.pr === what.number));
  if (!list.length) return 'Aucun commentaire ouvert.\n';
  let diff = null;
  if (list.some(n => n.target.type === 'edge')) {
    try { diff = what.run(); } catch { diff = null; }
  }
  let md = `# Commentaires de review (${list.length})\n\n`;
  md += 'Chaque commentaire vise une ligne, un fichier, une classe ou une méthode, un module, ou une dépendance entre modules.\n\n';
  for (const n of list) {
    const t = n.target;
    const where = t.type === 'edge' ? `dépendance \`${t.id.replace('->', ' → ')}\``
      : t.type === 'line' ? `\`${t.file}\` ligne ${t.line}${t.side === 'old' ? ' (ancienne version)' : ''}`
      : t.type === 'member' ? `\`${t.label}\` (\`${t.file}\` ligne ${t.line}, \`${t.signature}\`)`
      : t.type === 'file' ? `fichier \`${t.id}\`` : `module \`${t.id}\``;
    // Continuation lines stay inside the list item; GitHub text is quoted, so it cannot pose as ours.
    const text = n.github ? `commentaire GitHub transmis par le relecteur\n${n.text.split('\n').map(l => `  > ${l}`).join('\n')}` : n.text.split('\n').join('\n  ');
    md += `- [${n.status === 'resolved' ? 'x' : ' '}] **${where}** (${n.id}) : ${text}\n`;
    if (t.type === 'line' && t.code) md += `  - code visé : ${inline(t.code.trim())}\n`;
    const edge = t.type === 'edge' && diff && diff.edges[t.id];
    if (edge) for (const f of [...new Set(edge.refs.map(r => r.file))]) md += `  - vient de \`${f}\`\n`;
  }
  return md;
}

/** The page, with its data embedded for an export. */
function page(data) {
  // Replacer functions: the data may contain `$&`, which String.replace would interpret.
  const html = fs.readFileSync(VIEWER, 'utf8').replace('__ARCHDIFF_VERSION__', () => require('../package.json').version);
  return data ? html.replace('/*__ARCHDIFF_DATA__*/null', () => JSON.stringify(data).replace(/</g, '\\u003c')) : html;
}

/** Removes every line of source from an export; names, signatures and comments stay. */
function dropCode(d, state) {
  for (const f of d.triage.files) { f.hunks = []; f.codeOmitted = true; }
  for (const n of Object.values(d.nodes)) if (n.review) for (const c of n.review.classes) for (const m of c.members) { delete m.before; delete m.after; delete m.text; }
  for (const n of state.notes) delete n.target.code;
}

function serve(repo, what, opt) {
  const port = Number(opt.port || 4747);
  const { pr: _, ...noPr } = opt;
  let first = what.run(); // fail now, in the terminal, rather than in the browser
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    try {
      // Another site must not reach this server through DNS rebinding: notes end up in an agent's prompt.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return send(403, 'text/plain', 'forbidden');
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', page(null));
      if (req.method === 'GET' && url.pathname === '/api/diff') {
        const f = url.searchParams.get('from'), t = url.searchParams.get('to');
        const w = f || t ? target(repo, [f || 'HEAD~1', t || WORKTREE], noPr) : what;
        const d = (w === what && first) || w.run();
        first = null;
        return send(200, 'application/json', JSON.stringify(d));
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(200, 'application/json', JSON.stringify(loadState(repo)));
      if (req.method === 'GET' && url.pathname === '/api/notes.md') return send(200, 'text/markdown; charset=utf-8', notesMarkdown(repo, false, what));
      if (req.method === 'PUT' && url.pathname === '/api/state') {
        let body = '';
        req.on('data', c => { body += c; if (body.length > 5e6) req.destroy(); });
        req.on('end', () => {
          try { saveState(repo, JSON.parse(body)); send(200, 'application/json', '{"ok":true}'); }
          catch (e) { send(400, 'text/plain', String(e)); }
        });
        return;
      }
      send(404, 'text/plain', 'not found');
    } catch (e) { send(500, 'text/plain', String(e && e.stack || e)); }
  });
  server.on('error', e => {
    console.error('archdiff : ' + (e.code === 'EADDRINUSE' ? `le port ${port} est déjà pris, sans doute par un autre archdiff. Essaie --port ${port + 1}.` : e.message));
    process.exitCode = 2;
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`archdiff : http://localhost:${port}   (${what.label})`);
    console.log('Positions et commentaires enregistrés dans .archdiff/state.json');
    console.log('Ctrl+C pour arrêter.');
    if (!opt['no-open'] && !process.env.CI) {
      const url = `http://localhost:${port}`;
      const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
      try { require('child_process').spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch {}
    }
  });
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, opt } = parseArgs(rest);
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') { console.log(require('../package.json').version); return; }
  if (!cmd || opt.h || opt.help) { process.stdout.write(HELP); return; }
  const repo = path.resolve(opt.repo || '.');
  if (cmd === 'pr') {
    // archdiff pr            → ta branche courante depuis son point de départ
    // archdiff pr develop    → idem, contre develop
    // archdiff pr 123 | URL  → cette PR GitHub, sans changer de branche
    const arg = pos.shift();
    if (arg && /^#?\d+$|^https:/.test(arg)) opt.pr = arg;
    else if (arg) pos.push(arg);
  }
  const what = target(repo, pos, opt);

  switch (cmd) {
    case 'diff': {
      const d = what.run();
      if (opt.json) console.log(JSON.stringify(d, null, 2)); else printSummary(d);
      process.exitCode = d.stats.newViolations ? 1 : 0;
      break;
    }
    case 'triage': {
      const d = what.run();
      process.stdout.write(opt.json ? JSON.stringify(d.triage, null, 2) + '\n' : opt.md ? triageMarkdown(d) : triageText(d));
      break;
    }
    case 'pr':
    case 'serve': serve(repo, what, opt); break;
    case 'report': {
      const d = what.run();
      const md = reportMarkdown(d, { link: opt.link });
      if (opt.out) { fs.writeFileSync(opt.out, md); console.log(`Rapport : ${opt.out}`); } else process.stdout.write(md);
      // Inside GitHub Actions: expose the count as a step output.
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `new-violations=${d.stats.newViolations}\n`);
      process.exitCode = d.stats.newViolations ? 1 : 0;
      break;
    }
    case 'export': {
      const d = what.run();
      const state = loadState(repo);
      if (opt['no-code']) dropCode(d, state);
      const out = opt.o || opt.out || 'archdiff.html';
      fs.writeFileSync(out, page({ diff: d, state }));
      console.log(`Exporté : ${out}`);
      break;
    }
    case 'notes': process.stdout.write(notesMarkdown(repo, !!opt.all, what)); break;
    default: process.stdout.write(HELP); process.exitCode = 2;
  }
}

try { main(); } catch (e) { console.error('archdiff : ' + e.message); process.exitCode = 2; }
