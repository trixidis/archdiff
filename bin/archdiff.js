#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const { extractGraph, diffGraphs, WORKTREE } = require('../src/graph');
const { filePatches } = require('../src/patch');
const { reportMarkdown } = require('../src/report');

const VIEWER = path.join(__dirname, '..', 'viewer', 'index.html');

const HELP = `archdiff — diff Git d'architecture, en diagramme interactif

Usage:
  archdiff pr     [BASE | numéro]         revue de ta branche (ou de la PR n°) depuis son point de départ
  archdiff serve  [FROM] [TO] [options]   ouvre le diagramme interactif (http://localhost:4747)
  archdiff export [FROM] [TO] -o out.html exporte une page autonome (sans serveur)
  archdiff diff   [FROM] [TO] [--json]    résumé texte (ou JSON) du diff
  archdiff notes  [--all]                 commentaires ouverts, en Markdown (à donner à l'agent)
  archdiff report [FROM] [TO] [--out f]   rapport Markdown pour un commentaire de PR (avec schéma Mermaid)

FROM / TO : n'importe quelle révision Git. Par défaut FROM = point de départ de ta branche
(merge-base avec origin/main, master ou develop), TO = WORKTREE (fichiers sur disque).

Options:
  --repo DIR      dépôt à analyser (défaut : dossier courant)
  --by MODE       découpage : gradle (modules du settings.gradle) ou package (défaut : gradle si
                  le projet a plusieurs modules Gradle, sinon package)
  --depth N       profondeur des modules sous la racine (défaut : 2, implique --by package)
  --root PKG      package racine (défaut : préfixe commun détecté)
  --tests         inclure les sources de test
  --port N        port du serveur (défaut : 4747)
  --no-open       ne pas ouvrir le navigateur automatiquement
  --link URL      (report) lien vers la page interactive ou l'artefact CI

Fichiers dans le dépôt analysé :
  .archdiff/state.json   positions des modules + commentaires (à versionner)
  .archdiff/rules.json   règles, ex. {"forbid":[{"from":"domain*","to":"ui*","why":"le domaine ne connaît pas l'UI"}]}
`;

function parseArgs(argv) {
  const pos = [], opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json' || a === '--tests' || a === '--all' || a === '--no-open' || a === '-h' || a === '--help') opt[a.replace(/^-+/, '')] = true;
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
  return { positions: s.positions || {}, notes: s.notes || [] };
}
function saveState(repo, state) {
  fs.mkdirSync(stateDir(repo), { recursive: true });
  const clean = { positions: state.positions || {}, notes: state.notes || [] };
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

function compute(repo, from, to, opt) {
  checkRev(repo, from); checkRev(repo, to);
  const common = { repo, depth: Number(opt.depth || 2), root: opt.root, includeTests: !!opt.tests, by: opt.by || (opt.root || opt.depth ? 'package' : 'auto') };
  const b = extractGraph({ ...common, rev: to });
  const a = extractGraph({ ...common, rev: from, root: common.root ?? b.root, by: b.mode });
  const rules = readJson(path.join(stateDir(repo), 'rules.json'), {});
  const d = diffGraphs(a, b, rules);
  // Attach the real git diff of every changed file to the module's review.
  const changed = [];
  for (const n of Object.values(d.nodes)) if (n.review) for (const f of n.review.files) changed.push(f.file);
  const patches = filePatches(repo, from, to, changed);
  for (const n of Object.values(d.nodes)) if (n.review) for (const f of n.review.files) {
    const p = patches[f.file];
    if (p) Object.assign(f, p);
  }
  d.fromInfo = describeRev(repo, from);
  d.toInfo = describeRev(repo, to);
  d.repoName = path.basename(path.resolve(repo));
  return d;
}

function printSummary(d) {
  const s = d.stats;
  console.log(`${d.repoName}  ${d.fromInfo.label} → ${d.toInfo.label}   (${d.mode === 'gradle' ? 'modules Gradle' : `racine ${d.root || '-'}, profondeur ${d.depth}`})`);
  console.log(`modules  +${s.nodesAdded}  -${s.nodesRemoved}  ~${s.nodesChanged}     dépendances  +${s.edgesAdded}  -${s.edgesRemoved}`);
  for (const n of Object.values(d.nodes)) if (n.status === 'added' || n.status === 'removed')
    console.log(`  ${n.status === 'added' ? '+' : '-'} module ${n.id}`);
  for (const e of Object.values(d.edges)) if (e.status !== 'unchanged')
    console.log(`  ${e.status === 'added' ? '+' : '-'} ${e.from} → ${e.to}`);
  for (const v of d.violations)
    console.log(`  ${v.new ? '!! NOUVEAU' : '!'} ${v.rule}: ${v.edge}${v.why ? ' — ' + v.why : ''}`);
}

function notesMarkdown(repo, all) {
  const { notes } = loadState(repo);
  const list = notes.filter(n => all || n.status !== 'resolved');
  if (!list.length) return 'Aucun commentaire d\'architecture ouvert.\n';
  let md = `# Commentaires d'architecture (${list.length})\n\n`;
  md += 'Chaque commentaire vise un module (package Kotlin), une dépendance entre modules, ou une classe / méthode / propriété précise.\n\n';
  for (const n of list) {
    const target = n.target.type === 'edge' ? `dépendance \`${n.target.id.replace('->', ' → ')}\``
      : n.target.type === 'line' ? `\`${n.target.file}\` ligne ${n.target.line}${n.target.side === 'old' ? ' (ancienne version)' : ''} : \`${(n.target.code || '').trim()}\``
      : n.target.type === 'member' ? `\`${n.target.label}\` (\`${n.target.file}\` ligne ${n.target.line}, \`${n.target.signature}\`)`
      : `module \`${n.target.id}\``;
    md += `- [${n.status === 'resolved' ? 'x' : ' '}] **${target}** (${n.id}) : ${n.text}\n`;
  }
  return md;
}

function serve(repo, from, to, opt) {
  const port = Number(opt.port || 4747);
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); };
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(VIEWER, 'utf8').replace('__ARCHDIFF_VERSION__', require('../package.json').version));
      if (req.method === 'GET' && url.pathname === '/api/diff') {
        const f = url.searchParams.get('from') || from, t = url.searchParams.get('to') || to;
        return send(200, 'application/json', JSON.stringify(compute(repo, f, t, opt)));
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(200, 'application/json', JSON.stringify(loadState(repo)));
      if (req.method === 'GET' && url.pathname === '/api/notes.md') return send(200, 'text/markdown; charset=utf-8', notesMarkdown(repo, false));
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
  server.listen(port, '127.0.0.1', () => {
    console.log(`archdiff : http://localhost:${port}   (${from} → ${to})`);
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
  const to = pos[1] || WORKTREE;
  const from = pos[0] || branchStart(repo, null, to);

  switch (cmd) {
    case 'diff': {
      const d = compute(repo, from, to, opt);
      if (opt.json) console.log(JSON.stringify(d, null, 2)); else printSummary(d);
      process.exitCode = d.stats.newViolations ? 1 : 0;
      break;
    }
    case 'serve': serve(repo, from, to, opt); break;
    case 'pr': {
      // archdiff pr            → ta branche courante depuis son point de départ
      // archdiff pr develop    → idem, contre develop
      // archdiff pr 123        → la PR n°123 de GitHub, sans changer de branche
      const arg = pos[0];
      let head = WORKTREE, base = arg;
      if (arg && /^\d+$/.test(arg)) {
        console.log(`Récupération de la PR #${arg}…`);
        execFileSync('git', ['-C', repo, 'fetch', '--quiet', 'origin', `pull/${arg}/head`], { stdio: 'inherit' });
        head = gitOut(repo, ['rev-parse', 'FETCH_HEAD']);
        base = null;
      }
      const start = branchStart(repo, base, head);
      console.log(`Revue de ${head === WORKTREE ? 'ta branche (fichiers locaux compris)' : 'la PR #' + arg} depuis ${start.slice(0, 9)}`);
      serve(repo, start, head, opt);
      break;
    }
    case 'report': {
      const d = compute(repo, from, to, opt);
      const md = reportMarkdown(d, { link: opt.link });
      if (opt.out) { fs.writeFileSync(opt.out, md); console.log(`Rapport : ${opt.out}`); } else process.stdout.write(md);
      // Inside GitHub Actions: expose the count as a step output.
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `new-violations=${d.stats.newViolations}\n`);
      process.exitCode = d.stats.newViolations ? 1 : 0;
      break;
    }
    case 'export': {
      const d = compute(repo, from, to, opt);
      const payload = JSON.stringify({ diff: d, state: loadState(repo) }).replace(/</g, '\\u003c');
      const html = fs.readFileSync(VIEWER, 'utf8').replace('/*__ARCHDIFF_DATA__*/null', payload).replace('__ARCHDIFF_VERSION__', require('../package.json').version);
      const out = opt.o || opt.out || 'archdiff.html';
      fs.writeFileSync(out, html);
      console.log(`Exporté : ${out}`);
      break;
    }
    case 'notes': process.stdout.write(notesMarkdown(repo, !!opt.all)); break;
    default: process.stdout.write(HELP); process.exitCode = 2;
  }
}

try { main(); } catch (e) { console.error('archdiff : ' + e.message); process.exitCode = 2; }
