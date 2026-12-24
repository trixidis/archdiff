// Every file touched between two revisions, with its patch. Not limited to Kotlin.
'use strict';
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WORKTREE } = require('./graph');

const MAX_UNTRACKED = 1024 * 1024;

function git(repo, args) {
  // The user's own diff settings must not change the format we parse.
  return execFileSync('git', ['-C', repo, '-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024 });
}

/** Parses one file patch into { hunks: [{ oldStart, newStart, header, lines: [{ t, s, o, n }] }], added, removed } */
function parsePatch(text) {
  const hunks = [];
  let added = 0, removed = 0, cur = null, o = 0, n = 0, oLeft = 0, nLeft = 0;
  for (const l of text.split('\n')) {
    // Counting the lines left tells a hunk header from a changed line that looks like one.
    const h = !oLeft && !nLeft && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(l);
    if (h) {
      o = +h[1]; n = +h[3]; oLeft = h[2] === undefined ? 1 : +h[2]; nLeft = h[4] === undefined ? 1 : +h[4];
      cur = { oldStart: o, newStart: n, header: h[5].trim(), lines: [] }; hunks.push(cur);
      continue;
    }
    if (!cur || (!oLeft && !nLeft)) continue;
    const t = l[0], s = l.slice(1).replace(/\r$/, '');
    if (t === '+') { cur.lines.push({ t, s, n: n++ }); nLeft--; added++; }
    else if (t === '-') { cur.lines.push({ t, s, o: o++ }); oLeft--; removed++; }
    else if (t === ' ') { cur.lines.push({ t, s, o: o++, n: n++ }); oLeft--; nLeft--; }
  }
  return { hunks, added, removed };
}

/** @returns [{ path, oldPath, status: 'A'|'M'|'D'|'R'|'T', binary, hunks, added, removed, fingerprint }] */
function listChanges(repo, base, to) {
  const range = to === WORKTREE ? [base] : [base, to];
  const common = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--relative', '-M'];
  const names = git(repo, [...common, '--name-status', '-z', ...range, '--']).split('\0');
  const patches = git(repo, [...common, '-U3', ...range, '--']).split(/^(?=diff --git )/m).filter(p => p.startsWith('diff --git '));
  const out = [];
  let pi = 0;
  for (let i = 0; i < names.length - 1;) {
    const status = names[i++][0];
    const first = names[i++];
    const renamed = status === 'R' || status === 'C';
    const file = renamed ? names[i++] : first;
    if (status === 'U') continue; // unresolved conflict: git prints no patch for it
    let patch = patches[pi++] || '';
    if (status === 'T') patch += patches[pi++] || ''; // a type change is printed as delete + create
    out.push({ path: file, oldPath: status === 'A' ? null : first, status: status === 'C' ? 'A' : status, binary: /^(Binary files .* differ|GIT binary patch)$/m.test(patch.split(/^@@ /m)[0]), ...parsePatch(patch) });
  }
  if (to === WORKTREE) {
    for (const f of git(repo, ['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean)) {
      const p = path.join(repo, f);
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      const buf = st.size > MAX_UNTRACKED ? null : fs.readFileSync(p);
      const binary = !buf || buf.includes(0);
      const lines = binary ? [] : buf.toString('utf8').replace(/\n$/, '').split('\n').map((x, k) => ({ t: '+', s: x.replace(/\r$/, ''), n: k + 1 }));
      out.push({ path: f, oldPath: null, status: 'A', binary, hunks: lines.length ? [{ oldStart: 0, newStart: 1, header: '', lines }] : [], added: lines.length, removed: 0 });
    }
  }
  for (const c of out) {
    // Changed lines only: a rebase that merely shifts line numbers keeps the "read" mark.
    const h = crypto.createHash('sha1').update(`${c.status}\0${c.oldPath}\0${c.path}\0`);
    for (const k of c.hunks) for (const l of k.lines) if (l.t !== ' ') h.update(l.t + l.s + '\n');
    // Binary content is not in the patch, so identify it by its bytes.
    if (c.binary && c.status !== 'D') h.update(to === WORKTREE ? fs.readFileSync(path.join(repo, c.path)) : git(repo, ['rev-parse', `${to}:./${c.path}`]));
    c.fingerprint = h.digest('hex').slice(0, 12);
  }
  return out;
}

module.exports = { listChanges, parsePatch };
