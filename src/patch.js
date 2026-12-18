// Real line-by-line diffs (from `git diff`) for the files a review touches.
'use strict';
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const MAX_LINES = 4000;

/** Parse `git diff` unified output into { [path]: { hunks, added, removed, truncated } }. */
function parseUnified(text) {
  const files = {};
  let cur = null, hunk = null, o = 0, n = 0, oldPath = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { cur = null; hunk = null; oldPath = null; continue; }
    if (line.startsWith('--- ')) { oldPath = line.slice(4).replace(/^a\//, ''); continue; }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4) === '/dev/null' ? oldPath : line.slice(4).replace(/^b\//, '');
      cur = files[p] = { hunks: [], added: 0, removed: 0, truncated: false, lines: 0 };
      continue;
    }
    if (!cur) continue;
    const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
    if (m) { o = +m[1]; n = +m[2]; hunk = { oldStart: o, newStart: n, header: m[3] || '', lines: [] }; cur.hunks.push(hunk); continue; }
    if (!hunk || line.startsWith('\\')) continue;
    if (cur.lines >= MAX_LINES) { cur.truncated = true; continue; }
    const t = line[0], s = line.slice(1);
    if (t === '+') { hunk.lines.push({ t: '+', s, n: n++ }); cur.added++; }
    else if (t === '-') { hunk.lines.push({ t: '-', s, o: o++ }); cur.removed++; }
    else if (t === ' ') { hunk.lines.push({ t: ' ', s, o: o++, n: n++ }); }
    else continue;
    cur.lines++;
  }
  for (const f of Object.values(files)) delete f.lines;
  return files;
}

/** Whole file shown as added (new untracked file in the working tree). */
function allAdded(src) {
  const lines = src.replace(/\n$/, '').split('\n');
  const shown = lines.slice(0, MAX_LINES);
  return { hunks: [{ oldStart: 0, newStart: 1, header: '', lines: shown.map((s, i) => ({ t: '+', s, n: i + 1 })) }], added: lines.length, removed: 0, truncated: lines.length > MAX_LINES };
}

/**
 * @param {string} repo
 * @param {string} from revision
 * @param {string} to revision or 'WORKTREE'
 * @param {string[]} files paths relative to the repo root
 */
function filePatches(repo, from, to, files) {
  const out = {};
  if (!files.length) return out;
  const base = ['-C', repo, '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3'];
  for (let i = 0; i < files.length; i += 150) {
    const chunk = files.slice(i, i + 150);
    const args = to === 'WORKTREE' ? [...base, from, '--', ...chunk] : [...base, from, to, '--', ...chunk];
    let text = '';
    try { text = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); } catch (e) { text = e.stdout || ''; }
    Object.assign(out, parseUnified(text));
  }
  if (to === 'WORKTREE') {
    // Untracked files never show up in `git diff <rev>`.
    for (const f of files) if (!out[f]) {
      try { out[f] = allAdded(fs.readFileSync(path.join(repo, f), 'utf8')); } catch {}
    }
  }
  return out;
}

module.exports = { filePatches, parseUnified };
