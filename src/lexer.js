// Small Kotlin lexer and declaration scanner, for the triage. kotlin.js reads declarations for
// display; this one compares two sources token by token. Not a parser: when in doubt it reports a
// difference, so callers can prove that a change is harmless but never wrongly assume it.
'use strict';

const OPS = ['===', '!==', '..<', '?.', '?:', '!!', '::', '->', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '..'];
const ID_START = /[\p{L}_]/u, ID_PART = /[\p{L}\p{N}_]/u;

/** Tokens: { t: 'id'|'num'|'str'|'op'|'comment', v, line, endLine, nl (first on its line), ws (space before) } */
function tokenize(src) {
  const toks = [];
  let i = 0, line = 1, nl = true, ws = true, broken = false;
  const n = src.length;

  // End of a string literal starting at p, templates included.
  const stringEnd = p => {
    const raw = src.startsWith('"""', p);
    p += raw ? 3 : 1;
    while (p < n) {
      if (raw && src.startsWith('"""', p)) { p += 3; while (src[p] === '"') p++; return p; }
      if (!raw && src[p] === '"') return p + 1;
      if (!raw && src[p] === '\n') break;
      if (!raw && src[p] === '\\') { p += 2; continue; }
      if (src[p] === '$' && src[p + 1] === '{') { p = templateEnd(p + 2); continue; }
      p++;
    }
    broken = true;
    return Math.min(p, n);
  };
  const templateEnd = p => {
    let depth = 1;
    while (p < n) {
      const c = src[p];
      if (c === '"') { p = stringEnd(p); continue; }
      if (c === "'") { p = charEnd(p); continue; }
      if (c === '{') depth++;
      if (c === '}' && --depth === 0) return p + 1;
      p++;
    }
    broken = true;
    return n;
  };
  const charEnd = p => {
    const m = /^'(?:\\u[0-9a-fA-F]{4}|\\.|[^\\'\n]{1,2})'/.exec(src.slice(p, p + 10));
    if (!m) { broken = true; return p + 1; }
    return p + m[0].length;
  };
  // Kotlin block comments nest.
  const commentEnd = p => {
    let depth = 0;
    while (p < n) {
      if (src.startsWith('/*', p)) { depth++; p += 2; }
      else if (src.startsWith('*/', p)) { p += 2; if (--depth === 0) return p; }
      else p++;
    }
    broken = true;
    return n;
  };

  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; nl = true; ws = true; i++; continue; }
    if (/\s/.test(c) || c === '\uFEFF') { ws = true; i++; continue; }
    let j = i + 1, t = 'op', v = null;
    if (src.startsWith('//', i)) { t = 'comment'; while (j < n && src[j] !== '\n') j++; }
    else if (src.startsWith('/*', i)) { t = 'comment'; j = commentEnd(i); }
    else if (c === '"') { t = 'str'; j = stringEnd(i); }
    else if (c === "'") { t = 'str'; j = charEnd(i); }
    else if (c === '`') { t = 'id'; j = src.indexOf('`', i + 1) + 1; if (!j) { broken = true; j = n; } v = src.slice(i + 1, j - 1); }
    else if (/[0-9]/.test(c)) {
      t = 'num';
      while (j < n && (/[\w]/.test(src[j]) || (src[j] === '.' && /[0-9]/.test(src[j + 1] || '')) || (/[+-]/.test(src[j]) && /[eE]/.test(src[j - 1]) && !/^0[xX]/.test(src.slice(i, i + 2))))) j++;
    }
    else if (ID_START.test(c)) { t = 'id'; while (j < n && ID_PART.test(src[j])) j++; }
    else { const op = OPS.find(o => src.startsWith(o, i)); if (op) j = i + op.length; }
    const text = src.slice(i, j);
    const start = line;
    for (const ch of text) if (ch === '\n') line++;
    toks.push({ t, v: v ?? text.replace(/\r/g, ''), line: start, endLine: line, nl, ws });
    // A block comment does not hide the newline that precedes the next token.
    if (t !== 'comment') nl = false; else if (line > start) nl = true;
    ws = t === 'comment';
    i = j;
  }
  return { toks, broken };
}

const JUMPS = new Set(['return', 'break', 'continue', 'throw']);
const CLOSERS = new Set([')', ']', '}', '>', '->']);

/**
 * Canonical form of a token list: two sources with the same form differ only by layout.
 * Newlines are kept where Kotlin gives them a meaning (`a\n-b` is not `a - b`).
 */
function canonical(toks) {
  const out = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i], next = toks[i + 1], prev = toks[i - 1];
    if (t.v === ',' && t.t === 'op' && next && next.t === 'op' && CLOSERS.has(next.v)) continue; // trailing comma
    if (t.nl && prev) {
      const jump = JUMPS.has(prev.v) || (toks[i - 2]?.v === '@' && JUMPS.has(toks[i - 3]?.v));
      if (jump || (t.t === 'op' && /^[-+([{]/.test(t.v))) out.push({ t: 'nl', v: '\n' });
    }
    out.push(t.v === '@' && t.t === 'op' ? { t: 'op', v: t.ws ? ' @' : '@' } : t);
  }
  return out;
}
const sameTokens = (a, b) => a.length === b.length && a.every((x, i) => x.t === b[i].t && x.v === b[i].v);

const MODIFIERS = new Set('public private protected internal open abstract sealed data inner enum annotation value inline noinline crossinline infix operator suspend override lateinit const expect actual external tailrec final companion'.split(' '));
const DECL = new Set(['class', 'interface', 'object', 'fun', 'val', 'var', 'typealias']);
const EXPR_BEFORE = new Set(['=', '(', ',', '->', ':', '?:', '::', '.', '?.', '==', 'return', 'by', 'in', 'is', 'as', '&&', '||', '+']);

/** Source text of tokens, with the fewest spaces that keep identifiers apart. */
function compact(toks) {
  let s = '';
  for (let i = 0; i < toks.length; i++) {
    const p = toks[i - 1];
    if (p && p.t !== 'op' && toks[i].t !== 'op') s += ' ';
    s += toks[i].v;
  }
  return s;
}

/** Declarations outside function bodies: { name, path, kind, sig, isPrivate, top, line } */
function declarations(body) {
  const out = [];
  const scopes = []; // { type: bool, path, isPrivate }
  let parens = 0;
  let pending = null; // type declaration whose `{` is still to come
  for (let i = 0; i < body.length; i++) {
    const t = body[i], prev = body[i - 1];
    if (t.t === 'op') {
      if (t.v === '(' || t.v === '[') parens++;
      else if (t.v === ')' || t.v === ']') parens = Math.max(0, parens - 1);
      else if (t.v === '{') { scopes.push({ ...(pending || { type: false }), parens }); parens = 0; pending = null; }
      else if (t.v === '}') { const s = scopes.pop(); parens = s ? s.parens : 0; pending = null; }
      continue;
    }
    if (parens || scopes.some(s => !s.type) || t.t !== 'id' || !DECL.has(t.v)) continue;
    if (prev && EXPR_BEFORE.has(prev.v)) continue;
    if (t.v === 'fun' && body[i + 1]?.v === 'interface') continue;
    const mods = [];
    for (let k = i - 1; k >= 0 && body[k].t === 'id' && (MODIFIERS.has(body[k].v) || body[k].v === 'fun'); k--) mods.unshift(body[k].v);

    // Header: up to the body, the initialiser, or a line break that ends the declaration.
    let end = i + 1, depth = 0;
    for (; end < body.length; end++) {
      const x = body[end], p = body[end - 1];
      if (x.t === 'op' && (x.v === '(' || x.v === '[')) depth++;
      else if (x.t === 'op' && (x.v === ')' || x.v === ']')) { if (!depth) break; depth--; }
      else if (!depth && (x.v === '{' || x.v === '}' || (x.v === '=' && t.v !== 'typealias') || x.v === ';' || ((x.v === 'get' || x.v === 'set') && (t.v === 'val' || t.v === 'var') && body[end + 1]?.v === '(') || (x.v === 'by' && t.v !== 'class' && t.v !== 'object'))) break;
      else if (!depth && x.nl && !(x.t === 'op' && [':', ',', '.', '->', '<', '>'].includes(x.v)) && x.v !== 'where' && !(p.t === 'op' && [':', ',', '.', '->', '<', '='].includes(p.v))) {
        // `class A\n(…)` and `class A\nconstructor(…)` go on; anything else is a new statement.
        if (!((t.v === 'class' || t.v === 'fun') && (x.v === '(' || x.v === 'constructor'))) break;
      }
    }
    const head = body.slice(i, end);
    const isType = t.v === 'class' || t.v === 'interface' || t.v === 'object';
    let name;
    if (isType || t.v === 'typealias') name = head[1] && head[1].t === 'id' ? head[1].v : 'Companion';
    else {
      let angle = 0;
      for (let k = 1; k < head.length; k++) {
        const x = head[k];
        if (x.v === '<') angle++; else if (x.v === '>') angle--;
        else if (!angle && x.t === 'op' && (x.v === ':' || (x.v === '(' && name))) break;
        else if (!angle && x.t === 'id') name = x.v;
      }
    }
    if (!name) continue;
    const owner = scopes[scopes.length - 1];
    const isPrivate = mods.includes('private') || !!owner?.isPrivate;
    const path = owner ? `${owner.path}.${name}` : name;
    const shown = mods.filter(m => m !== 'public');
    out.push({ name, path, kind: t.v, sig: [...shown, compact(canonical(head).filter(x => x.t !== 'nl').map(x => ({ ...x, v: x.v.trim() })))].join(' '), isPrivate, top: !owner, line: t.line });
    if (isType) pending = { type: true, path, isPrivate };
    i = end - 1;
    // The `{` right after a type header opens its body; otherwise the type has none.
    if (isType && body[end]?.v !== '{') pending = null;
  }
  return out;
}

/** Everything the triage needs to know about one Kotlin source. */
function analyze(src) {
  const { toks, broken } = tokenize(src);
  const code = toks.filter(t => t.t !== 'comment');
  let pkg = '';
  const imports = new Map(), wildcards = [];
  const body = [];
  let i = 0, header = true;
  while (i < code.length) {
    const t = code[i];
    if (header && t.nl && t.t === 'id' && (t.v === 'package' || t.v === 'import')) {
      const parts = [];
      let j = i + 1, star = false, alias = null;
      for (; j < code.length && !code[j].nl; j++) {
        if (code[j].v === ';') { j++; break; }
        if (code[j].v === '*') star = true;
        else if (code[j].v === 'as') { alias = code[j + 1]?.v; j++; }
        else if (code[j].t === 'id') parts.push(code[j].v);
      }
      const name = parts.join('.');
      if (t.v === 'package') pkg = name;
      else if (star) wildcards.push(name);
      else imports.set(alias || parts[parts.length - 1], name);
      i = j;
      continue;
    }
    if (t.t === 'id' && DECL.has(t.v)) header = false;
    body.push(t);
    i++;
  }
  const ids = new Set(body.filter(t => t.t === 'id').map(t => t.v));
  // `"$name"` and `"${name}"` use names too.
  for (const t of body) if (t.t === 'str' && t.v.includes('$')) for (const m of t.v.matchAll(/[\p{L}_][\p{L}\p{N}_]*/gu)) ids.add(m[0]);
  return { broken, pkg, imports, wildcards: wildcards.sort(), body, canon: canonical(body), decls: declarations(body), ids, comments: toks.filter(t => t.t === 'comment') };
}

module.exports = { tokenize, analyze, canonical, sameTokens, compact };
