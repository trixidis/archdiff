// Extracts a package-level dependency graph from Kotlin sources at a git revision,
// and computes the diff between two graphs.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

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
    parsed.push({ file, pkg: pm[1], imports, loc });
  }
  const allPkgs = [...new Set(parsed.map(p => p.pkg))];
  // Root: given explicitly, or the longest prefix shared by every package (but never the whole of a package).
  let root = opts.root;
  if (root == null) {
    root = commonPrefix(allPkgs);
    if (allPkgs.length === 1) root = root.split('.').slice(0, -1).join('.');
  }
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
  for (const p of parsed) {
    const from = nodeOf(p.pkg);
    if (!from) continue;
    const n = (nodes[from] ||= { id: from, layer: from.split('.')[0], files: [], loc: 0, sourceSets: [] });
    n.files.push(p.file);
    n.loc += p.loc;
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
  return { rev, root, depth, nodes, edges };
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
      if (na.files.some(f => !fb.has(f)) || nb.files.some(f => !fa.has(f))) status = 'changed';
    }
    nodes[id] = {
      id, layer: base.layer, status,
      files: base.files, loc: nb ? nb.loc : 0, locBefore: na ? na.loc : 0,
      filesAdded: nb && na ? nb.files.filter(f => !na.files.includes(f)) : nb ? nb.files : [],
      filesRemoved: na && nb ? na.files.filter(f => !nb.files.includes(f)) : na ? na.files : [],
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
