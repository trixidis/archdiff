// Extracts a package-level dependency graph from Kotlin sources at a git revision,
// and computes the diff between two graphs.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseKotlin } = require('./kotlin');

const WORKTREE = 'WORKTREE';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function listKotlinFiles(repo, rev) {
  if (rev === WORKTREE) {
    const out = git(repo, ['ls-files', '--cached', '--others', '--exclude-standard']);
    return out.split('\n').filter(f => f.endsWith('.kt') && fs.existsSync(path.join(repo, f)));
  }
  const out = git(repo, ['ls-tree', '-r', '--name-only', rev]);
  return out.split('\n').filter(f => f.endsWith('.kt'));
}

function readFiles(repo, rev, files) {
  if (rev === WORKTREE) return files.map(f => [f, fs.readFileSync(path.join(repo, f), 'utf8')]);
  // One `git cat-file --batch` call instead of one process per file.
  const input = files.map(f => `${rev}:${f}`).join('\n') + '\n';
  const buf = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input, maxBuffer: 512 * 1024 * 1024 });
  const result = [];
  let pos = 0;
  for (const f of files) {
    const nl = buf.indexOf(10, pos);
    const header = buf.slice(pos, nl).toString();
    pos = nl + 1;
    const m = header.match(/ blob (\d+)$/);
    if (!m) continue;
    const size = Number(m[1]);
    result.push([f, buf.slice(pos, pos + size).toString('utf8')]);
    pos += size + 1;
  }
  return result;
}

const PKG_RE = /^\s*package\s+([\w.]+)/m;
const IMPORT_RE = /^\s*import\s+([\w.]+)(\.\*)?(?:\s+as\s+\w+)?\s*$/gm;

function isTestPath(f) {
  return /(^|\/)(test|androidTest|commonTest|androidUnitTest|iosTest|jvmTest|testFixtures)(\/|$)/.test(f);
}

function sourceSetOf(f) {
  const m = f.match(/src\/([^/]+)\//);
  return m ? m[1] : 'main';
}

/**
 * Deepest package prefix that holds at least 90% of the files, so a stray sample app or test
 * helper in another package doesn't drag the root up to `com`.
 */
function guessRoot(filePkgs) {
  if (!filePkgs.length) return '';
  const distinct = [...new Set(filePkgs)];
  if (distinct.length === 1) return distinct[0].split('.').slice(0, -1).join('.');
  let root = '';
  for (;;) {
    const inRoot = filePkgs.filter(p => !root || p === root || p.startsWith(root + '.'));
    const counts = {};
    for (const p of inRoot) {
      const rest = root ? p.slice(root.length + 1) : p;
      if (!rest) continue;
      const seg = rest.split('.')[0];
      counts[seg] = (counts[seg] || 0) + 1;
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (!best || best[1] < 0.9 * filePkgs.length) return root;
    const next = root ? root + '.' + best[0] : best[0];
    // Stop before descending into a leaf package: modules must still split below the root.
    if (!filePkgs.some(p => p.startsWith(next + '.'))) return root;
    root = next;
  }
}

function commonPrefix(pkgs) {
  if (!pkgs.length) return '';
  let parts = pkgs[0].split('.');
  for (const p of pkgs) {
    const q = p.split('.');
    let i = 0;
    while (i < parts.length && i < q.length && parts[i] === q[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join('.');
}

/**
 * @param {object} opts { repo, rev, depth, root, includeTests }
 * @returns {{rev, root, nodes: object, edges: object}}
 */
function extractGraph(opts) {
  const { repo, rev, depth = 2, includeTests = false } = opts;
  let files = listKotlinFiles(repo, rev);
  if (!includeTests) files = files.filter(f => !isTestPath(f));
  const parsed = [];
  for (const [file, src] of readFiles(repo, rev, files)) {
    const pm = src.match(PKG_RE);
    if (!pm) continue;
    const imports = [];
    let m;
    IMPORT_RE.lastIndex = 0;
    while ((m = IMPORT_RE.exec(src))) imports.push({ name: m[1], wildcard: !!m[2] });
    const loc = src.split('\n').length;
    parsed.push({ file, pkg: pm[1], imports, loc, src });
  }
  const allPkgs = [...new Set(parsed.map(p => p.pkg))];
  // Root: given explicitly, or the longest prefix shared by every package (but never the whole of a package).
  let root = opts.root;
  if (root == null) root = guessRoot(parsed.map(p => p.pkg));
  const pkgSet = new Set(allPkgs);

  const nodeOf = pkg => {
    if (root && pkg !== root && !pkg.startsWith(root + '.')) return null;
    const rel = root ? (pkg === root ? '' : pkg.slice(root.length + 1)) : pkg;
    if (!rel) return '(root)';
    return rel.split('.').slice(0, depth).join('.');
  };

  // Resolve an import to a known package: longest prefix of the import that is a package.
  const resolve = (name, wildcard) => {
    if (wildcard && pkgSet.has(name)) return name;
    const parts = name.split('.');
    for (let i = parts.length - 1; i > 0; i--) {
      const cand = parts.slice(0, i).join('.');
      if (pkgSet.has(cand)) return cand;
    }
    return null;
  };

  const nodes = {};
  const edges = {};
  // Kept out of the JSON output (non-enumerable): file contents, used to diff declarations.
  const sources = {};
  for (const p of parsed) {
    const from = nodeOf(p.pkg);
    if (!from) continue;
    const n = (nodes[from] ||= { id: from, layer: from.split('.')[0], files: [], loc: 0, sourceSets: [] });
    n.files.push(p.file);
    n.loc += p.loc;
    sources[p.file] = p.src;
    (n.hashes ||= {})[p.file] = crypto.createHash('sha1').update(p.src).digest('hex').slice(0, 12);
    const ss = sourceSetOf(p.file);
    if (!n.sourceSets.includes(ss)) n.sourceSets.push(ss);
    for (const imp of p.imports) {
      const target = resolve(imp.name, imp.wildcard);
      if (!target) continue;
      const to = nodeOf(target);
      if (!to || to === from) continue;
      const key = `${from}->${to}`;
      const e = (edges[key] ||= { id: key, from, to, weight: 0, refs: [] });
      e.weight++;
      if (e.refs.length < 50) e.refs.push({ file: p.file, import: imp.name });
    }
  }
  const graph = { rev, root, depth, nodes, edges };
  Object.defineProperty(graph, 'sources', { value: sources, enumerable: false });
  return graph;
}

function globToRe(glob) {
  return new RegExp('^' + glob.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}

/** rules: { forbid: [{ from: "domain*", to: "ui*", why: "..." }] } */
function checkRules(graph, rules) {
  const out = [];
  for (const r of (rules && rules.forbid) || []) {
    const f = globToRe(r.from), t = globToRe(r.to);
    for (const e of Object.values(graph.edges)) {
      if (f.test(e.from) && t.test(e.to)) out.push({ edge: e.id, rule: `${r.from} ↛ ${r.to}`, why: r.why || '' });
    }
  }
  return out;
}

const MAX_LINES = 400;
const norm = t => (t || '').replace(/\s+/g, ' ').trim();
const cap = t => { const l = (t || '').split('\n'); return l.length > MAX_LINES ? l.slice(0, MAX_LINES).join('\n') + '\n…' : (t || ''); };
const kindGroup = k => (k === 'val' || k === 'var') ? 'prop' : k;

function declsOf(graph, files) {
  const out = new Map();
  for (const f of files) {
    const src = graph.sources[f];
    if (src == null) continue;
    let decls;
    try { decls = parseKotlin(src, f.split('/').pop()); } catch { continue; }
    for (const c of decls) {
      const key = c.kind === 'file' ? `(fichier) ${c.name}` : c.name;
      if (!out.has(key)) out.set(key, { ...c, key, file: f });
    }
  }
  return out;
}

function keyMembers(members) {
  const count = {};
  for (const m of members) { const k = kindGroup(m.kind) + ':' + m.name; count[k] = (count[k] || 0) + 1; }
  return members.map(m => {
    const base = kindGroup(m.kind) + ':' + m.name;
    return [count[base] > 1 ? `${base}(${m.paramTypes || ''})` : base, m];
  });
}

function diffMembers(before, after) {
  const A = new Map(keyMembers(before)), B = new Map(keyMembers(after));
  const out = [];
  for (const [key, m] of B) {
    const o = A.get(key);
    let status = 'unchanged';
    if (!o) status = 'added';
    else if (o.signature !== m.signature) status = 'signature';
    else if (norm(o.text) !== norm(m.text)) status = 'body';
    const entry = { key, kind: m.kind, name: m.name, signature: m.signature, visibility: m.visibility, line: m.line, status };
    if (o && o.signature !== m.signature) entry.signatureBefore = o.signature;
    if (o) entry.lineBefore = o.line;
    if (status !== 'unchanged') { entry.after = cap(m.text); if (o) entry.before = cap(o.text); }
    out.push(entry);
  }
  for (const [key, o] of A) if (!B.has(key))
    out.push({ key, kind: o.kind, name: o.name, signature: o.signature, visibility: o.visibility, line: o.line, status: 'removed', before: cap(o.text) });
  return out;
}

/** Class- and member-level review of one module between two graphs. */
function reviewNode(a, b, na, nb) {
  const filesA = na ? na.files : [], filesB = nb ? nb.files : [];
  const changedFiles = [...new Set([...filesA, ...filesB])].filter(f =>
    !(na && nb && na.hashes[f] && nb.hashes[f] && na.hashes[f] === nb.hashes[f]));
  if (!changedFiles.length) return null;
  const files = changedFiles.map(f => ({ file: f, status: !filesA.includes(f) ? 'added' : !filesB.includes(f) ? 'removed' : 'modified' }));
  // Compare every declaration of the module (so a class moved between files is matched by name),
  // but only report classes touched by a changed file.
  const DA = declsOf(a, filesA), DB = declsOf(b, filesB);
  const touched = new Set(changedFiles);
  const classes = [];
  const counts = { added: 0, removed: 0, modified: 0 };
  for (const key of new Set([...DA.keys(), ...DB.keys()])) {
    const ca = DA.get(key), cb = DB.get(key);
    if (!touched.has((cb || ca).file) && !(ca && touched.has(ca.file))) continue;
    const members = diffMembers(ca ? ca.members : [], cb ? cb.members : []);
    let status = !ca ? 'added' : !cb ? 'removed' : (ca.signature !== cb.signature || members.some(m => m.status !== 'unchanged')) ? 'changed' : 'unchanged';
    if (status === 'unchanged') continue;
    for (const m of members) {
      if (m.status === 'added') counts.added++;
      else if (m.status === 'removed') counts.removed++;
      else if (m.status !== 'unchanged') counts.modified++;
    }
    const c = cb || ca;
    const entry = { key, name: c.name, kind: c.kind, file: c.file, line: c.line, status, signature: c.signature, members };
    if (ca && cb && ca.signature !== cb.signature) entry.signatureBefore = ca.signature;
    classes.push(entry);
  }
  const order = { changed: 0, added: 1, removed: 2 };
  classes.sort((x, y) => order[x.status] - order[y.status] || x.name.localeCompare(y.name));
  return { files, classes, counts };
}

/**
 * Full outline of a module (every class and member, by name) for the component view,
 * annotated with the statuses from the review.
 */
function outlineNode(a, b, na, nb, review) {
  const src = nb ? b : a, node = nb || na;
  const decls = [...declsOf(src, node.files).values()].sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line);
  const rc = new Map((review ? review.classes : []).map(c => [c.key, c]));
  const out = decls.map(c => {
    const r = rc.get(c.key);
    const rm = r ? new Map(r.members.map(m => [m.name + '|' + m.kind, m.status])) : null;
    const members = c.members.map(m => ({ name: m.name, kind: m.kind, status: rm ? (rm.get(m.name + '|' + m.kind) || 'unchanged') : nb ? 'unchanged' : 'removed' }));
    if (r) for (const m of r.members) if (m.status === 'removed') members.push({ name: m.name, kind: m.kind, status: 'removed' });
    return { key: c.key, name: c.kind === 'file' ? c.name : c.name, kind: c.kind, file: c.file, line: c.line, status: r ? r.status : nb ? 'unchanged' : 'removed', members };
  });
  for (const r of rc.values()) if (r.status === 'removed' && !out.some(o => o.key === r.key))
    out.push({ key: r.key, name: r.name, kind: r.kind, file: r.file, line: r.line, status: 'removed', members: r.members.map(m => ({ name: m.name, kind: m.kind, status: 'removed' })) });
  return out;
}

function diffGraphs(a, b, rules) {
  const nodes = {};
  const ids = new Set([...Object.keys(a.nodes), ...Object.keys(b.nodes)]);
  for (const id of ids) {
    const na = a.nodes[id], nb = b.nodes[id];
    const base = nb || na;
    let status = 'unchanged';
    if (!na) status = 'added';
    else if (!nb) status = 'removed';
    else {
      const fa = new Set(na.files), fb = new Set(nb.files);
      if (na.files.some(f => !fb.has(f)) || nb.files.some(f => !fa.has(f)) || nb.files.some(f => na.hashes[f] !== nb.hashes[f])) status = 'changed';
    }
    const review = (a.sources && b.sources) ? reviewNode(a, b, na, nb) : null;
    nodes[id] = {
      id, layer: base.layer, status,
      files: base.files, loc: nb ? nb.loc : 0, locBefore: na ? na.loc : 0,
      filesAdded: nb && na ? nb.files.filter(f => !na.files.includes(f)) : nb ? nb.files : [],
      filesRemoved: na && nb ? na.files.filter(f => !nb.files.includes(f)) : na ? na.files : [],
      filesModified: na && nb ? nb.files.filter(f => na.hashes[f] && na.hashes[f] !== nb.hashes[f]) : [],
      review,
      outline: (a.sources && b.sources) ? outlineNode(a, b, na, nb, review) : [],
    };
  }
  const edges = {};
  const eids = new Set([...Object.keys(a.edges), ...Object.keys(b.edges)]);
  for (const id of eids) {
    const ea = a.edges[id], eb = b.edges[id];
    const base = eb || ea;
    edges[id] = {
      id, from: base.from, to: base.to,
      status: !ea ? 'added' : !eb ? 'removed' : 'unchanged',
      weight: eb ? eb.weight : 0, weightBefore: ea ? ea.weight : 0,
      refs: base.refs,
    };
  }
  // Cycles between two nodes are worth flagging on their own.
  const violations = checkRules(b, rules).map(v => ({ ...v, new: !checkRules(a, rules).some(o => o.edge === v.edge) }));
  for (const e of Object.values(b.edges)) {
    if (e.from < e.to && b.edges[`${e.to}->${e.from}`]) {
      violations.push({ edge: e.id, rule: 'cycle', why: `${e.from} ⇄ ${e.to}`, new: !(a.edges[e.id] && a.edges[`${e.to}->${e.from}`]) });
    }
  }
  const count = (obj, s) => Object.values(obj).filter(x => x.status === s).length;
  return {
    from: a.rev, to: b.rev, root: b.root, depth: b.depth,
    nodes, edges, violations,
    stats: {
      nodesAdded: count(nodes, 'added'), nodesRemoved: count(nodes, 'removed'), nodesChanged: count(nodes, 'changed'),
      edgesAdded: count(edges, 'added'), edgesRemoved: count(edges, 'removed'),
      newViolations: violations.filter(v => v.new).length,
    },
  };
}

module.exports = { extractGraph, diffGraphs, checkRules, WORKTREE };
