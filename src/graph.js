// Extracts a package-level dependency graph from Kotlin sources at a git revision,
// and computes the diff between two graphs.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { cycleViolations } = require('./cycles');
const { parseKotlin } = require('./kotlin');
const { readGradleProject } = require('./gradle');

const WORKTREE = 'WORKTREE';

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function listAllFiles(repo, rev) {
  if (rev === WORKTREE) {
    // -z: git quotes non-ASCII paths otherwise.
    const out = git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    return out.split('\0').filter(f => f && fs.existsSync(path.join(repo, f)));
  }
  return git(repo, ['ls-tree', '-r', '-z', '--name-only', rev]).split('\0').filter(Boolean);
}

function readFiles(repo, rev, files) {
  if (rev === WORKTREE) return files.map(f => [f, fs.readFileSync(path.join(repo, f), 'utf8')]);
  // One `git cat-file --batch` call instead of one process per file.
  // `./` keeps paths relative to --repo when it is a subdirectory.
  const input = files.map(f => `${rev}:./${f}`).join('\n') + '\n';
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

const isKotlin = f => f.endsWith('.kt');
/** Every Kotlin source of a revision, tests included, as [path, text] pairs. */
const readKotlin = (repo, rev) => readFiles(repo, rev, listAllFiles(repo, rev).filter(isKotlin));

// A name segment is an identifier or a backticked one; [ \t] (not \s) keeps matches on one line.
const SEG = '(?:\\w+|`[^`\\n]+`)';
const NAME = `${SEG}(?:\\.${SEG})*`;
const PKG_RE = new RegExp(`^[ \\t]*package[ \\t]+(${NAME})`, 'm');
// Tolerates `;`, a trailing // or /* */ comment, and CRLF.
const IMPORT_RE = new RegExp(`^[ \\t]*import[ \\t]+(${NAME})(\\.\\*)?(?:[ \\t]+as[ \\t]+${SEG})?[ \\t]*;?[ \\t]*(?:\\/\\/.*|\\/\\*.*?\\*\\/[ \\t]*)?\\r?$`, 'gm');
const unquote = s => s.replace(/`/g, '');

function isTestPath(f) {
  // Any source set whose name contains "test" (test, androidTest, testDemo, testFixtures…), and benchmarks.
  return /(^|\/)(test|androidTest|commonTest|androidUnitTest|iosTest|jvmTest|testFixtures)(\/|$)/.test(f)
    || /(^|\/)src\/[^/]*[tT]est[^/]*\//.test(f) || /(^|\/)src\/[^/]*[bB]enchmark[^/]*\//.test(f);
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
  const allFiles = listAllFiles(repo, rev);
  // `kotlin` avoids reading the revision twice when the caller already did.
  const kotlin = (opts.kotlin || readKotlin(repo, rev)).filter(([f]) => includeTests || !isTestPath(f));
  const parsed = [];
  for (const [file, src] of kotlin) {
    const pm = src.match(PKG_RE);
    if (!pm) continue;
    const imports = [];
    let m;
    IMPORT_RE.lastIndex = 0;
    while ((m = IMPORT_RE.exec(src))) imports.push({ name: unquote(m[1]), wildcard: !!m[2] });
    const loc = src.split('\n').length;
    parsed.push({ file, pkg: unquote(pm[1]), imports, loc, src });
  }
  if (opts.by !== 'package') {
    const readOne = f => { const r = readFiles(repo, rev, [f]); return r.length ? r[0][1] : null; };
    const gp = readGradleProject(readOne, allFiles);
    if (gp) return gradleGraph(opts, gp, parsed);
    if (opts.by === 'gradle') throw new Error('Pas de projet Gradle multi-modules (settings.gradle[.kts] avec au moins 2 include).');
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
    (n.hashes ||= {})[p.file] = hash(p.src);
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
  const graph = { rev, root, depth, nodes, edges, mode: 'package' };
  Object.defineProperty(graph, 'sources', { value: sources, enumerable: false });
  return graph;
}

// CRLF-normalised, so a Windows checkout does not look like an edit.
const hash = t => crypto.createHash('sha1').update(t.replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
const TYPEALIAS_RE = /^\s*(?:(?:public|internal|private)\s+)?typealias\s+(\w+)/gm;

/**
 * One node per Gradle module. Edges come from two sources, kept apart on each edge:
 * imports that resolve to a symbol declared in another module, and project() dependencies
 * declared in build files.
 */
function gradleGraph(opts, gp, parsed) {
  const { rev, includeTests = false } = opts;
  const nodes = {}, edges = {}, sources = {};
  for (const m of gp.modules) {
    const id = m.path.slice(1), segs = id.split(':');
    const n = nodes[id] = { id, layer: segs.length > 1 ? segs[0] : '(racine)', label: segs.length > 1 ? segs.slice(1).join(':') : id, gradlePath: m.path, files: [], loc: 0, sourceSets: [], hashes: {}, buildFile: m.buildFile };
    if (m.buildFile && m.buildText != null) { sources[m.buildFile] = m.buildText; n.hashes[m.buildFile] = hash(m.buildText); }
  }
  // Which module declares each top-level symbol (class, function, property, typealias)?
  const fqn = new Map(), pkgMods = new Map();
  const addTo = (map, k, v) => { let s = map.get(k); if (!s) map.set(k, s = new Set()); s.add(v); };
  for (const p of parsed) {
    const mod = gp.moduleOf(p.file);
    if (!mod) continue;
    p.mod = mod.slice(1);
    addTo(pkgMods, p.pkg, p.mod);
    let decls = [];
    try { decls = parseKotlin(p.src); } catch {}
    for (const c of decls) {
      if (c.kind === 'file') for (const mm of c.members) addTo(fqn, p.pkg + '.' + mm.name.split('.').pop(), p.mod);
      else if (!c.name.includes('.')) addTo(fqn, p.pkg + '.' + c.name, p.mod);
    }
    let t; TYPEALIAS_RE.lastIndex = 0;
    while ((t = TYPEALIAS_RE.exec(p.src))) addTo(fqn, p.pkg + '.' + t[1], p.mod);
  }
  const declared = {};
  for (const m of gp.modules) declared[m.path.slice(1)] = new Set(m.deps.filter(d => includeTests || !d.test).map(d => d.to.slice(1)));
  const resolve = (from, name, wildcard) => {
    let set = null;
    if (wildcard) set = pkgMods.get(name);
    else {
      const parts = name.split('.');
      for (let i = parts.length; i > 1 && !set; i--) set = fqn.get(parts.slice(0, i).join('.'));
    }
    if (!set || set.has(from)) return null;
    if (set.size === 1) return [...set][0];
    // Same symbol in several modules (e.g. a test double): prefer the one the module depends on.
    return [...set].find(m => declared[from].has(m)) || [...set].sort()[0];
  };
  const edge = (from, to) => (edges[`${from}->${to}`] ||= { id: `${from}->${to}`, from, to, weight: 0, refs: [], gradle: false });
  for (const p of parsed) {
    if (!p.mod) continue;
    const n = nodes[p.mod];
    n.files.push(p.file); n.loc += p.loc;
    sources[p.file] = p.src; n.hashes[p.file] = hash(p.src);
    const ss = sourceSetOf(p.file);
    if (!n.sourceSets.includes(ss)) n.sourceSets.push(ss);
    for (const imp of p.imports) {
      const to = resolve(p.mod, imp.name, imp.wildcard);
      if (!to) continue;
      const e = edge(p.mod, to);
      e.weight++;
      if (e.refs.length < 50) e.refs.push({ file: p.file, import: imp.name });
    }
  }
  for (const m of gp.modules) for (const d of m.deps) {
    if (d.test && !includeTests) continue;
    const e = edge(m.path.slice(1), d.to.slice(1));
    e.gradle = true;
    if (!(e.configs ||= []).includes(d.config)) e.configs.push(d.config);
  }
  const graph = { rev, root: '', depth: 0, nodes, edges, mode: 'gradle' };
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
    else entry.text = m.text && m.text.split('\n').length <= 120 ? m.text : cap(m.text).split('\n').slice(0, 120).join('\n') + '\n…';
    out.push(entry);
  }
  for (const [key, o] of A) if (!B.has(key))
    out.push({ key, kind: o.kind, name: o.name, signature: o.signature, visibility: o.visibility, line: o.line, status: 'removed', before: cap(o.text) });
  return out;
}

// ---------- public API ----------
const isApiVis = v => v === 'public' || v === 'protected';
/** A class is visible from other modules only if it and every enclosing class are public. */
function classIsApi(decls, c) {
  if (!c) return false;
  if (c.kind === 'file') return true;
  if (!isApiVis(c.visibility)) return false;
  const parts = c.name.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const parent = decls.get(parts.slice(0, i).join('.'));
    if (parent && !isApiVis(parent.visibility)) return false;
  }
  return true;
}
const memberIsApi = (clsApi, m) => !!(clsApi && m && m.kind !== 'init' && isApiVis(m.visibility));
/** Name another module would import to use this declaration. */
const symbolOf = (c, m) => c.kind === 'file' ? (m ? m.name.split('.').pop() : null) : c.name.split('.')[0];

/**
 * Changes to what other modules can see. breaking: removed, signature changed, or no longer
 * public. additive: new public declaration, or one that became public. Bodies don't count.
 */
function apiChanges(DA, DB, classes) {
  const items = [];
  for (const cls of classes) {
    const ca = DA.get(cls.key), cb = DB.get(cls.key);
    const apiA = classIsApi(DA, ca), apiB = classIsApi(DB, cb);
    const where = { cls: cls.key, clsName: cls.kind === 'file' ? cls.file.split('/').pop() : cls.name, file: cls.file };
    if (cls.kind !== 'file') {
      if (!ca && apiB) { items.push({ ...where, what: 'class', change: 'added', breaking: false, signature: cb.signature, symbol: symbolOf(cb) }); continue; }
      if (!cb && apiA) { items.push({ ...where, what: 'class', change: 'removed', breaking: true, signatureBefore: ca.signature, symbol: symbolOf(ca) }); continue; }
      if (ca && cb && (apiA || apiB) && (ca.signature !== cb.signature || apiA !== apiB)) {
        items.push({ ...where, what: 'class', change: apiA && apiB ? 'changed' : apiB ? 'published' : 'hidden', breaking: apiA, signature: cb.signature, signatureBefore: ca.signature, symbol: symbolOf(cb) });
      }
      if (!ca || !cb) continue; // members of a class added/removed as a whole are covered above
    }
    const MA = new Map(keyMembers(ca ? ca.members : [])), MB = new Map(keyMembers(cb ? cb.members : []));
    for (const m of cls.members) {
      if (m.status === 'unchanged' || m.status === 'body') { m.api = m.status === 'body' ? null : m.api; continue; }
      const o = MA.get(m.key), nm = MB.get(m.key);
      const inA = memberIsApi(apiA, o), inB = memberIsApi(apiB, nm);
      if (!inA && !inB) continue;
      const change = !o ? 'added' : !nm ? 'removed' : inA && inB ? 'changed' : inB ? 'published' : 'hidden';
      const breaking = change === 'removed' || change === 'changed' || change === 'hidden';
      m.api = breaking ? 'breaking' : 'additive';
      items.push({ ...where, what: 'member', member: m.name, kind: m.kind, change, breaking, signature: nm ? nm.signature : undefined, signatureBefore: o ? o.signature : undefined, symbol: symbolOf(cb || ca, nm || o) });
    }
  }
  items.sort((x, y) => (y.breaking - x.breaking) || x.clsName.localeCompare(y.clsName));
  return items;
}

/** Class- and member-level review of one module between two graphs. */
function reviewNode(a, b, na, nb) {
  const filesA = na ? na.files : [], filesB = nb ? nb.files : [];
  const withBuild = (n, fs) => n && n.buildFile ? [...fs, n.buildFile] : fs;
  const allA = withBuild(na, filesA), allB = withBuild(nb, filesB);
  const changedFiles = [...new Set([...allA, ...allB])].filter(f =>
    !(na && nb && na.hashes[f] && nb.hashes[f] && na.hashes[f] === nb.hashes[f]));
  if (!changedFiles.length) return null;
  const files = changedFiles.map(f => ({ file: f, status: !allA.includes(f) ? 'added' : !allB.includes(f) ? 'removed' : 'modified' }));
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
  const api = apiChanges(DA, DB, classes);
  for (const c of classes) {
    const ci = api.filter(i => i.cls === c.key);
    if (ci.length) c.api = ci.some(i => i.breaking) ? 'breaking' : 'additive';
  }
  return { files, classes, counts, api };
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
      const tracked = n => n.buildFile ? [...n.files, n.buildFile] : n.files;
      if (na.files.some(f => !fb.has(f)) || nb.files.some(f => !fa.has(f)) || tracked(nb).some(f => na.hashes[f] !== nb.hashes[f])) status = 'changed';
    }
    const review = (a.sources && b.sources) ? reviewNode(a, b, na, nb) : null;
    nodes[id] = {
      id, layer: base.layer, label: base.label, gradlePath: base.gradlePath, buildFile: base.buildFile, status,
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
    if (b.mode === 'gradle') {
      edges[id].gradle = !!(eb && eb.gradle); edges[id].gradleBefore = !!(ea && ea.gradle);
      if (base.configs) edges[id].configs = base.configs;
    }
  }
  const violations = checkRules(b, rules).map(v => ({ ...v, new: !checkRules(a, rules).some(o => o.edge === v.edge) }));
  violations.push(...cycleViolations(a, b));
  // Blast radius of public API changes: who depends on the module (directly, transitively),
  // and which direct dependents import a symbol whose API changed.
  const rev = {};
  for (const e of Object.values(b.edges)) (rev[e.to] ||= []).push(e.from);
  for (const n of Object.values(nodes)) {
    const items = n.review && n.review.api;
    if (!items || !items.length) continue;
    const direct = [...new Set(rev[n.id] || [])].sort();
    const seen = new Set(direct), queue = [...direct];
    while (queue.length) for (const x of rev[queue.shift()] || []) if (!seen.has(x) && x !== n.id) { seen.add(x); queue.push(x); }
    const symbols = new Set(items.map(i => i.symbol).filter(Boolean));
    const users = {};
    for (const d of direct) {
      const refs = [...((a.edges[`${d}->${n.id}`] || {}).refs || []), ...((b.edges[`${d}->${n.id}`] || {}).refs || [])];
      const used = new Set();
      for (const r of refs) for (const seg of r.import.split('.')) if (symbols.has(seg)) used.add(seg);
      if (used.size) users[d] = [...used].sort();
    }
    n.api = {
      breaking: items.filter(i => i.breaking).length,
      additive: items.filter(i => !i.breaking).length,
      dependents: direct,
      transitive: [...seen].sort(),
      users,
      leaf: direct.length === 0, // nobody depends on it: its "API" changes put no other module at risk
    };
  }
  const count = (obj, s) => Object.values(obj).filter(x => x.status === s).length;
  return {
    from: a.rev, to: b.rev, root: b.root, depth: b.depth, mode: b.mode,
    nodes, edges, violations,
    stats: {
      nodesAdded: count(nodes, 'added'), nodesRemoved: count(nodes, 'removed'), nodesChanged: count(nodes, 'changed'),
      filesModified: Object.values(nodes).reduce((n, x) => n + x.filesModified.length, 0),
      edgesAdded: count(edges, 'added'), edgesRemoved: count(edges, 'removed'),
      newViolations: violations.filter(v => v.new).length,
      apiModules: Object.values(nodes).filter(n => n.api && !n.api.leaf).length,
      apiBreakingModules: Object.values(nodes).filter(n => n.api && n.api.breaking && !n.api.leaf).length,
    },
  };
}

module.exports = { readKotlin, isTestPath, globToRe, extractGraph, diffGraphs, checkRules, WORKTREE };
