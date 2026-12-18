// Lightweight Kotlin declaration extractor: classes, properties and functions with their
// signatures and source text. Not a full parser: it blanks out comments and strings, tracks
// brace depth, and reads declarations that start a line in a class body or at file level.
'use strict';

const ANN = String.raw`(?:@[\w.:]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?\s+)*`;
const MODS = String.raw`((?:(?:public|private|internal|protected|abstract|open|final|sealed|data|enum|inner|value|annotation|expect|actual|override|suspend|inline|operator|infix|tailrec|external|const|lateinit|companion|fun(?=\s+interface))\s+)*)`;
const CLASS_RE = new RegExp(String.raw`^${ANN}${MODS}(class|interface|object)\b\s*(\w+|\x60[^\x60]+\x60)?`);
const FUN_RE = new RegExp(String.raw`^${ANN}${MODS}fun\b\s*(<[^>]*(?:<[^>]*>[^>]*)*>\s*)?(?:((?:[\w?]|<(?:[^<>]|<[^<>]*>)*>)(?:[\w.?]|<(?:[^<>]|<[^<>]*>)*>)*?)\.)?(\w+|\x60[^\x60]+\x60)\s*\(`);
const INIT_RE = new RegExp(String.raw`^${ANN}${MODS}(init\s*\{|constructor\s*\()`);
const PROP_RE = new RegExp(String.raw`^${ANN}${MODS}(val|var)\s+(<[^>]*>\s*)?(?:([^\s(=:]+)\.)?(\w+|\x60[^\x60]+\x60)`);

const ws = s => s.replace(/\s+/g, ' ').trim();

/** Replace comments and string contents with spaces, keeping offsets and newlines. */
function blank(src) {
  const out = src.split('');
  const n = src.length;
  const fill = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  let i = 0;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { let j = i; while (j < n && src[j] !== '\n') j++; fill(i, j); i = j; }
    else if (c === '/' && d === '*') {
      let j = i + 2, depth = 1;
      while (j < n && depth) { if (src[j] === '/' && src[j + 1] === '*') { depth++; j += 2; } else if (src[j] === '*' && src[j + 1] === '/') { depth--; j += 2; } else j++; }
      fill(i, j); i = j;
    } else if (c === '"' && d === '"' && src[i + 2] === '"') {
      let j = i + 3; while (j < n && !(src[j] === '"' && src[j + 1] === '"' && src[j + 2] === '"')) j++;
      while (src[j + 3] === '"') j++;
      fill(i + 1, j + 2); i = j + 3;
    } else if (c === '"') {
      let j = i + 1, tpl = 0;
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === '$' && src[j + 1] === '{') { tpl++; j += 2; continue; }
        if (tpl && src[j] === '}') { tpl--; j++; continue; }
        if (!tpl && (src[j] === '"' || src[j] === '\n')) break;
        j++;
      }
      fill(i + 1, j); i = j + 1;
    } else if (c === '\'') {
      let j = i + 1; if (src[j] === '\\') j += 2; else j++;
      while (j < n && j < i + 10 && src[j] !== '\'') j++;
      fill(i + 1, j); i = j + 1;
    } else i++;
  }
  return out.join('');
}

function matchClose(text, open) {
  const o = text[open], c = { '(': ')', '{': '}', '<': '>' }[o];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return i;
  }
  return text.length - 1;
}

/** Split on top-level commas (ignoring those inside () <> [] {}). */
function splitTop(s) {
  const parts = []; let depth = 0, cur = '';
  for (const ch of s) {
    if ('(<[{'.includes(ch)) depth++;
    else if (')>]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function stripDefault(p) {
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if ('(<[{'.includes(ch)) depth++;
    else if (')>]}'.includes(ch) && p[i - 1] !== '-') depth--;
    else if (ch === '=' && depth === 0 && p[i + 1] !== '>') return p.slice(0, i);
  }
  return p;
}

function cleanParam(p) {
  return ws(stripDefault(p).replace(new RegExp('^\\s*' + ANN), '').replace(/^\s*(vararg|noinline|crossinline)\s+/, '$1 '));
}

/** Read a type annotation starting at `i` (just after ':'), up to '=', '{', 'by', 'where' or end of line. */
function readType(text, i) {
  let depth = 0, j = i;
  for (; j < text.length; j++) {
    const ch = text[j];
    if ('(<['.includes(ch)) depth++;
    else if (')]'.includes(ch) || (ch === '>' && text[j - 1] !== '-')) depth--;
    else if (depth <= 0 && (ch === '=' || ch === '{' || ch === '\n' || ch === ';')) break;
    else if (depth <= 0 && /\s(by|where)\s/.test(text.slice(j, j + 7)) && /^\s(by|where)\s/.test(text.slice(j))) break;
  }
  return [ws(text.slice(i, j)), j];
}

function visibilityOf(mods) {
  const m = mods.match(/\b(public|private|internal|protected)\b/);
  return m ? m[1] : 'public';
}

/**
 * @returns {Array<{name, kind, signature, visibility, line, members: Array<{kind, name, signature, visibility, line, text}>}>}
 * Top-level functions and properties are grouped in a pseudo-class whose kind is 'file'.
 */
function parseKotlin(src, fileName = 'file.kt') {
  const text = blank(src);
  const n = text.length;
  const depthAt = new Int32Array(n + 1);
  let depth = 0;
  for (let i = 0; i < n; i++) { depthAt[i] = depth; if (text[i] === '{') depth++; else if (text[i] === '}') depth--; }
  depthAt[n] = depth;
  const lineOf = (() => { const starts = [0]; for (let i = 0; i < n; i++) if (src[i] === '\n') starts.push(i + 1); return idx => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= idx) lo = mid; else hi = mid - 1; } return lo + 1; }; })();

  const fileScope = { cls: { name: fileName, kind: 'file', signature: '', visibility: 'public', line: 1, members: [] }, depth: 0, end: n };
  const classes = [];
  const stack = [fileScope];
  const siblings = new Map([[fileScope, []]]); // scope -> [{member, start}]
  let skipUntil = -1;

  let lineStart = 0;
  while (lineStart <= n) {
    let nl = text.indexOf('\n', lineStart); if (nl === -1) nl = n;
    let p = lineStart; while (p < nl && (text[p] === ' ' || text[p] === '\t')) p++;
    if (p < nl && p >= skipUntil) {
      while (stack.length > 1 && p >= stack[stack.length - 1].end) stack.pop();
      const scope = stack[stack.length - 1];
      if (depthAt[p] === scope.depth) {
        const rest = text.slice(p, Math.min(n, p + 2000));
        let m;
        if ((m = CLASS_RE.exec(rest)) && !(m[2] === 'object' && !m[3] && !/companion/.test(m[1]) && false)) {
          const mods = m[1] || '';
          const kindWord = /\benum\b/.test(mods) ? 'enum' : /\bdata\b/.test(mods) ? 'data class' : /\bsealed\b/.test(mods) ? 'sealed ' + m[2] : /\bcompanion\b/.test(mods) ? 'companion object' : /\bfun\b/.test(mods) ? 'fun interface' : m[2];
          const simple = (m[3] || 'Companion').replace(/`/g, '');
          const parentName = scope === fileScope ? '' : scope.cls.name + '.';
          // Header: generics, constructor, supertypes, up to the body brace (if any).
          let j = p + m[0].length, ctor = '', supers = '', body = -1, paren = 0, headerEnd = j;
          if (text[j] === '<') j = matchClose(text, j) + 1;
          for (; j < n; j++) {
            const ch = text[j];
            if (ch === '(') { if (paren === 0 && !ctor && !supers) { const close = matchClose(text, j); ctor = text.slice(j + 1, close); j = close; continue; } paren++; }
            else if (ch === ')') paren--;
            else if (paren === 0 && ch === '{') { body = j; break; }
            else if (paren === 0 && ch === ':' && !supers) { supers = ' '; continue; }
            else if (paren === 0 && ch === '\n') {
              const before = text.slice(p, j).trimEnd(), after = text.slice(j + 1, j + 200).trimStart();
              if (!/[,:(]$/.test(before) && !/^[,:).{]|^where\b/.test(after)) break;
            }
            if (supers) supers += ch;
          }
          headerEnd = body === -1 ? j : body;
          supers = ws(supers.replace(/\{$/, ''));
          const ctorParams = ctor ? splitTop(ctor).map(cleanParam).filter(Boolean) : [];
          const genericsMatch = text.slice(p + m[0].length).match(/^\s*<[^{(\n]*?>/);
          const signature = ws(`${ws(mods)} ${m[2]} ${simple}${genericsMatch ? ws(genericsMatch[0]) : ''}${ctor ? '(' + ctorParams.join(', ') + ')' : ''}${supers ? ' : ' + supers : ''}`);
          const cls = { name: parentName + simple, kind: kindWord, signature, visibility: visibilityOf(mods), line: lineOf(p), members: [] };
          classes.push(cls);
          const classText = src.slice(p, headerEnd);
          for (const cp of ctorParams) {
            const pm = cp.match(/^(?:(?:private|public|internal|protected|override|open)\s+)*(val|var)\s+(\w+)\s*:\s*(.+)$/);
            if (pm) cls.members.push({ kind: pm[1], name: pm[2], signature: cp, visibility: visibilityOf(cp), line: cls.line, text: '', ctor: true });
          }
          cls.headerText = classText;
          siblings.get(scope).push({ member: { kind: 'class', name: simple, cls }, start: lineStart });
          if (body !== -1) {
            const end = matchClose(text, body);
            const sc = { cls, depth: depthAt[body] + 1, end };
            stack.push(sc); siblings.set(sc, []);
            skipUntil = body + 1;
            // One-line body (`companion object { const val X = 1 }`): read the rest of this line too.
            if (body < nl) { lineStart = body + 1; continue; }
          } else skipUntil = headerEnd;
        } else if ((m = FUN_RE.exec(rest))) {
          const open = p + m[0].length - 1;
          const close = matchClose(text, open);
          const params = splitTop(text.slice(open + 1, close)).map(cleanParam).filter(Boolean);
          let k = close + 1; while (k < n && (text[k] === ' ' || text[k] === '\t')) k++;
          let ret = 'Unit';
          if (text[k] === ':') ret = readType(text, k + 1)[0];
          else if (text[k] === '=') ret = '(inféré)';
          const name = m[4].replace(/`/g, '');
          const recv = m[3] ? m[3] + '.' : '';
          const gen = m[2] ? ws(m[2]) + ' ' : '';
          const member = { kind: 'fun', name: recv + name, signature: ws(`${ws(m[1] || '')} fun ${gen}${recv}${name}(${params.join(', ')}): ${ret}`), visibility: visibilityOf(m[1] || ''), line: lineOf(p), paramTypes: params.map(x => x.replace(/^[^:]*:\s*/, '')).join(',') };
          scope.cls.members.push(member);
          siblings.get(scope).push({ member, start: lineStart });
          skipUntil = close + 1;
        } else if (scope !== fileScope && (m = INIT_RE.exec(rest))) {
          const isInit = m[2].startsWith('init');
          const open = p + m[0].length - 1;
          let params = '';
          if (!isInit) params = splitTop(text.slice(open + 1, matchClose(text, open))).map(cleanParam).filter(Boolean).join(', ');
          const sameKind = scope.cls.members.filter(x => x.kind === (isInit ? 'init' : 'constructor')).length;
          const member = isInit
            ? { kind: 'init', name: 'init' + (sameKind ? ' #' + (sameKind + 1) : ''), signature: 'init { … }', visibility: 'public', line: lineOf(p) }
            : { kind: 'constructor', name: 'constructor', signature: ws(`${ws(m[1] || '')} constructor(${params})`), visibility: visibilityOf(m[1] || ''), line: lineOf(p), paramTypes: params };
          scope.cls.members.push(member);
          siblings.get(scope).push({ member, start: lineStart });
          skipUntil = isInit ? open + 1 : matchClose(text, open) + 1;
        } else if ((m = PROP_RE.exec(rest))) {
          let k = p + m[0].length; while (k < n && (text[k] === ' ' || text[k] === '\t')) k++;
          let type = '';
          if (text[k] === ':') type = readType(text, k + 1)[0];
          const name = m[5].replace(/`/g, '');
          const recv = m[4] ? m[4] + '.' : '';
          const member = { kind: m[2], name: recv + name, signature: ws(`${ws(m[1] || '')} ${m[2]} ${recv}${name}${type ? ': ' + type : ''}`), visibility: visibilityOf(m[1] || ''), line: lineOf(p) };
          scope.cls.members.push(member);
          siblings.get(scope).push({ member, start: lineStart });
        }
      }
    }
    lineStart = nl + 1;
  }

  // Source text of each member: from its line to the next sibling's line (or the end of its scope).
  for (const [scope, list] of siblings) {
    list.forEach((s, idx) => {
      if (s.member.kind === 'class') return;
      const end = idx + 1 < list.length ? list[idx + 1].start : (scope === fileScope ? n : scope.end);
      // Pull back over trailing blank lines, comments and annotations that belong to the next declaration.
      const lines = src.slice(s.start, end).replace(/\s+$/, '').split('\n');
      while (lines.length > 1 && /^\s*(@[\w.]+(\(.*\))?|\/\/.*|\/\*.*|\*.*|)\s*$/.test(lines[lines.length - 1])) lines.pop();
      s.member.text = lines.join('\n');
    });
  }
  const result = classes.map(c => { const { headerText, ...rest } = c; return rest; });
  if (fileScope.cls.members.length) result.unshift(fileScope.cls);
  return result;
}

module.exports = { parseKotlin, blank };
