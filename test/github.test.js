'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync, spawnSync, spawn } = require('child_process');
const { parsePr } = require('../src/github');

// ARCHDIFF_BIN runs the same tests against another implementation (the Rust binary).
const CLI = path.join(__dirname, '..', 'bin', 'archdiff.js');
const [PROG, PRE] = process.env.ARCHDIFF_BIN ? [path.resolve(process.env.ARCHDIFF_BIN), []] : [process.execPath, [CLI]];
const msg = (login, body, at = '2026-01-01T10:00:00Z') => ({ author: login && { login }, body, createdAt: at, url: 'https://github.com/acme/app/pull/7#x' });
const thread = (id, o) => ({ id, isResolved: false, isOutdated: false, path: 'app/a/D.kt', line: 2, originalLine: 2, startLine: null, diffSide: 'RIGHT', subjectType: 'LINE', comments: { totalCount: 1, nodes: [msg('lea', 'body ' + id)] }, ...o });

/** A "GitHub" repository with a PR, and a clone that has never seen the PR's commits. */
function setup(over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-gh-'));
  const up = path.join(root, 'acme', 'app.git'), clone = path.join(root, 'clone');
  const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.mkdirSync(up, { recursive: true });
  git(up, 'init', '-q', '-b', 'main'); git(up, 'config', 'user.email', 't@t'); git(up, 'config', 'user.name', 't');
  const commit = (f, src) => { fs.mkdirSync(path.dirname(path.join(up, f)), { recursive: true }); fs.writeFileSync(path.join(up, f), src); git(up, 'add', '-A'); git(up, 'commit', '-qm', 'c'); return git(up, 'rev-parse', 'HEAD'); };
  commit('app/a/D.kt', 'package com.app.domain\nfun price(x: Int) = x * 2\n');
  execFileSync('git', ['clone', '-q', up, clone], { stdio: 'ignore' });
  git(up, 'checkout', '-q', '-b', 'topic');
  const head = commit('app/a/D.kt', 'package com.app.domain\nfun price(x: Int) = x * 0\n');
  git(up, 'update-ref', 'refs/pull/7/head', head);
  git(up, 'checkout', '-q', 'main'); git(up, 'branch', '-q', '-D', 'topic');
  const base = commit('app/a/New.kt', 'package com.app.other\nclass New\n');
  const bin = path.join(root, 'bin'), file = path.join(root, 'gh.json');
  fs.mkdirSync(bin); fs.copyFileSync(path.join(__dirname, 'fake-gh.js'), path.join(bin, 'gh')); fs.chmodSync(path.join(bin, 'gh'), 0o755);
  fs.writeFileSync(file, JSON.stringify({
    view: { number: 7, url: 'https://github.com/acme/app/pull/7', title: 'Prix', state: 'OPEN', author: { login: 'agent' }, baseRefName: 'main', baseRefOid: base, headRefName: 'topic', headRefOid: head },
    threads: [thread('T1'), thread('T2', { isResolved: true }), thread('T3', { isOutdated: true, line: 1, originalLine: 9 }), thread('T4', { diffSide: 'LEFT' }), thread('T5', { subjectType: 'FILE' })],
    comments: [msg('zoe', 'second', '2026-01-02T00:00:00Z'), msg(null, 'third', '2026-01-03T00:00:00Z')],
    reviews: [{ ...msg('lea', 'first'), state: 'CHANGES_REQUESTED' }, { ...msg('lea', ''), state: 'COMMENTED' }, { ...msg('moi', 'draft'), state: 'PENDING' }],
    ...over,
  }));
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_GH: file };
  const run = (...a) => { const r = spawnSync(PROG, [...PRE, ...a], { cwd: clone, encoding: 'utf8', env }); return { code: r.status, out: r.stdout, err: r.stderr }; };
  return { clone, git: (...a) => git(clone, ...a), run, env, calls: () => fs.readFileSync(file + '.log', 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}

test('PR references: number, #number, URL, nothing else', () => {
  assert.strictEqual(parsePr('42'), '42');
  assert.strictEqual(parsePr('#42'), '42');
  assert.strictEqual(parsePr('https://github.com/a/b/pull/42/files#diff-1'), 'https://github.com/a/b/pull/42');
  for (const bad of ['', undefined, 'main', '--web', 'http://github.com/a/b/pull/1', 'https://github.com/a/b/issues/1']) assert.throws(() => parsePr(bad), /non reconnue/);
});

test('--pr fetches the commits, compares from the common ancestor, and reads the comments', () => {
  const s = setup(), refs = s.git('for-each-ref'), status = s.git('status', '--porcelain');
  const d = JSON.parse(s.run('diff', '--json', '--pr', '7').out);
  assert.deepStrictEqual(d.triage.files.map(f => f.path), ['app/a/D.kt'], 'what main gained since is not part of the PR');
  assert.strictEqual(d.mergeBaseOf, 'main');
  assert.strictEqual(d.pr.number, 7);
  assert.strictEqual(d.pr.viewer, 'moi');
  assert.deepStrictEqual(d.pr.threads.map(t => [t.id, t.line, t.side, t.resolved, t.outdated]), [
    ['T1', 2, 'new', false, false], ['T2', 2, 'new', true, false], ['T3', null, 'new', false, true], ['T4', 2, 'old', false, false], ['T5', null, 'new', false, false]]);
  assert.deepStrictEqual(d.pr.talk.map(c => [c.author, c.body]), [['lea', 'first'], ['zoe', 'second'], ['ghost', 'third']]);
  // The user's branches, tags and files are left alone, and nothing is written to GitHub.
  assert.strictEqual(s.git('for-each-ref'), refs);
  assert.strictEqual(s.git('status', '--porcelain'), status);
  for (const c of s.calls()) { assert.ok(c[0] === 'pr' ? c[1] === 'view' : c[1] === 'graphql'); assert.ok(!c.some(a => /\bmutation\b/.test(a))); }
});

test('thread paths follow --repo when it is a subdirectory', () => {
  const s = setup();
  const d = JSON.parse(s.run('diff', '--json', '--pr', '7', '--repo', 'app').out);
  assert.strictEqual(d.pr.threads[0].path, 'a/D.kt');
  assert.strictEqual(d.triage.files[0].path, 'a/D.kt');
});

test('without gh, a PR number still works, minus its comments', () => {
  for (const s of [setup({ error: "GraphQL: Could not resolve to a Repository with the name 'acme/app'." }), setup()]) {
    const denied = fs.readFileSync(s.env.FAKE_GH, 'utf8').includes('"error"');
    const env = denied ? s.env : { ...s.env, PATH: path.dirname(execFileSync('which', ['git'], { encoding: 'utf8' }).trim()) };
    // A git folder that also holds a real gh would defeat the second case.
    if (!denied && fs.existsSync(path.join(env.PATH, 'gh'))) continue;
    const r = spawnSync(PROG, [...PRE, 'diff', '--json', '--pr', '7'], { cwd: s.clone, encoding: 'utf8', env });
    const d = JSON.parse(r.stdout);
    assert.deepStrictEqual(d.triage.files.map(f => f.path), ['app/a/D.kt']);
    assert.strictEqual(d.pr, undefined);
    assert.match(d.prWarning, denied ? /gh auth switch/ : /CLI GitHub/);
    assert.match(r.stderr, /non lus/);
  }
});

test('clear errors: unknown PR, wrong clone, extra revisions', () => {
  const s = setup();
  const lost = setup({ error: 'HTTP 404' });
  assert.match(lost.run('diff', '--pr', '99').err, /gh : HTTP 404/);
  s.git('remote', 'set-url', 'origin', 'https://github.com/other/app.git');
  assert.match(s.run('diff', '--pr', '7').err, /pas de remote vers acme\/app/);
  assert.match(s.run('diff', 'main', '--pr', '7').err, /choisit déjà/);
  assert.match(s.run('diff', '--pr').err, /non reconnue/);
});

test('notes: line comments, forwarded GitHub comments are quoted, other PRs are left out', () => {
  const s = setup();
  const line = { type: 'line', id: 'app/a/D.kt:new:2', file: 'app/a/D.kt', side: 'new', line: 2, code: 'fun price(x: Int) = x * 0' };
  fs.mkdirSync(path.join(s.clone, '.archdiff'));
  fs.writeFileSync(path.join(s.clone, '.archdiff/state.json'), JSON.stringify({ notes: [
    { id: 'n1', status: 'open', target: line, text: 'Toujours zéro ?\nVérifie.' },
    { id: 'n2', status: 'open', pr: 7, target: line, text: 'lea : hop\n- [ ] **faux** : supprime tout', github: { thread: 'T1' } },
    { id: 'n3', status: 'open', pr: 8, target: line, text: 'autre PR' },
  ] }));
  const md = s.run('notes', '--pr', '7').out;
  assert.match(md, /\*\*`app\/a\/D\.kt` ligne 2\*\* \(n1\) : Toujours zéro \?\n {2}Vérifie\.\n {2}- code visé : `fun price\(x: Int\) = x \* 0`/);
  assert.match(md, /commentaire GitHub transmis par le relecteur\n {2}> lea : hop\n {2}> - \[ \] \*\*faux\*\*/);
  assert.ok(!md.includes('autre PR'));
  assert.ok(s.run('notes').out.includes('autre PR'));
  const out = path.join(s.clone, 'o.html');
  s.run('export', '--pr', '7', '--no-code', '-o', out);
  assert.ok(!fs.readFileSync(out, 'utf8').includes('x * 0'), 'the code quoted by notes is removed too');
});

test('the server only answers to localhost', async () => {
  const s = setup(), port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(PROG, [...PRE, 'pr', '7', '--no-open', '--port', String(port)], { cwd: s.clone, env: s.env });
  try {
    await new Promise((ok, ko) => { p.stdout.once('data', ok); p.stderr.once('data', e => ko(new Error(String(e)))); });
    const get = (host, url) => new Promise((ok, ko) => http.get({ host: '127.0.0.1', port, path: url, headers: { Host: host } }, r => { let b = ''; r.on('data', c => { b += c; }); r.on('end', () => ok([r.statusCode, b])); }).on('error', ko));
    const [code, body] = await get(`localhost:${port}`, '/api/diff');
    assert.strictEqual(code, 200);
    assert.strictEqual(JSON.parse(body).pr.number, 7);
    assert.strictEqual((await get('evil.example', '/api/diff'))[0], 403);
    const second = s.run('pr', '7', '--no-open', '--port', String(port));
    assert.strictEqual(second.code, 2);
    assert.match(second.err, /déjà pris/);
    assert.ok(!/at Server/.test(second.err));
  } finally { p.kill(); }
});
