'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// ARCHDIFF_BIN runs the same tests against another implementation (the Rust binary).
const CLI = path.join(__dirname, '..', 'bin', 'archdiff.js');
const [PROG, PRE] = process.env.ARCHDIFF_BIN ? [path.resolve(process.env.ARCHDIFF_BIN), []] : [process.execPath, [CLI]];
const K = (pkg, ...imports) => `package ${pkg}\n\n${imports.map(i => `import ${i}`).join('\n')}\n\nclass X\n`;

// Small temp-repo helper: init on main, local identity, commit() writes files (null deletes).
function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-cli-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  const write = files => {
    for (const [f, src] of Object.entries(files)) {
      const p = path.join(dir, f);
      if (src === null) { fs.rmSync(p); continue; }
      fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, src);
    }
  };
  const commit = files => { write(files); git('add', '-A'); git('commit', '-qm', 'c'); return git('rev-parse', 'HEAD'); };
  return { dir, git, write, commit };
}

function cli(dir, ...args) {
  const r = spawnSync(PROG, [...PRE, ...args, '--repo', dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const json = r => JSON.parse(r.out);

test('merge-base is the default base, --direct compares both sides', () => {
  const r = mkRepo();
  const c1 = r.commit({ 'a/D.kt': K('com.app.domain'), 'a/U.kt': K('com.app.ui') });
  r.git('checkout', '-q', '-b', 'feature');
  r.commit({ 'a/F.kt': K('com.app.feature', 'com.app.domain.X') });
  r.git('checkout', '-q', 'main');
  r.commit({ 'a/Data.kt': K('com.app.data') });
  r.git('checkout', '-q', 'feature');

  const d = json(cli(r.dir, 'diff', 'main', 'HEAD', '--json', '--depth', '1'));
  assert.ok(!d.nodes.data, 'what main added after the branch point is not a change of the branch');
  assert.strictEqual(d.nodes.feature.status, 'added');
  assert.strictEqual(d.fromInfo.rev, c1);
  assert.strictEqual(d.mergeBaseOf, 'main');
  assert.match(cli(r.dir, 'diff', 'main', 'HEAD', '--depth', '1').out, /ancêtre commun/);

  const direct = json(cli(r.dir, 'diff', 'main', 'HEAD', '--json', '--depth', '1', '--direct'));
  assert.strictEqual(direct.nodes.data.status, 'removed');
  assert.strictEqual(direct.mergeBaseOf, null);

  // FROM already an ancestor of TO: nothing to report
  const anc = json(cli(r.dir, 'diff', 'HEAD~1', 'HEAD', '--json', '--depth', '1'));
  assert.strictEqual(anc.mergeBaseOf, null);
});

function rulesRepo() {
  const r = mkRepo();
  r.commit({
    'a/D.kt': K('com.app.domain'), 'a/U.kt': K('com.app.ui'),
    '.archdiff/rules.json': JSON.stringify({ forbid: [{ from: 'feature*', to: 'domain*' }] }),
  });
  r.git('checkout', '-q', '-b', 'feature');
  return r;
}

test('rules emptied by the branch are still enforced from the base', () => {
  const r = rulesRepo();
  r.commit({ 'a/F.kt': K('com.app.feature', 'com.app.domain.X'), '.archdiff/rules.json': '{}' });
  const res = cli(r.dir, 'diff', 'main', 'HEAD', '--json', '--depth', '1');
  assert.strictEqual(res.code, 1);
  const d = json(res);
  assert.strictEqual(d.rulesChange, 'modified');
  assert.ok(d.violations.some(v => v.new && v.rule === 'feature* ↛ domain*'));
  assert.match(cli(r.dir, 'diff', 'main', 'HEAD', '--depth', '1').out, /ATTENTION/);
});

test('rules removed by the branch are reported as removed', () => {
  const r = rulesRepo();
  r.commit({ 'a/F.kt': K('com.app.feature', 'com.app.domain.X'), '.archdiff/rules.json': null });
  const res = cli(r.dir, 'diff', 'main', 'HEAD', '--json', '--depth', '1');
  assert.strictEqual(res.code, 1);
  assert.strictEqual(json(res).rulesChange, 'removed');
});

test('rules only on disk are still used', () => {
  const r = mkRepo();
  r.commit({ 'a/D.kt': K('com.app.domain'), 'a/U.kt': K('com.app.ui') });
  r.commit({ 'a/U.kt': K('com.app.ui', 'com.app.domain.X') });
  r.write({ '.archdiff/rules.json': JSON.stringify({ forbid: [{ from: 'ui*', to: 'domain*' }] }) });
  const res = cli(r.dir, 'diff', 'HEAD~1', 'HEAD', '--json', '--depth', '1');
  assert.strictEqual(res.code, 1);
  assert.strictEqual(json(res).rulesChange, null);
});

test('invalid rules in the applied file fail with exit 2', () => {
  const r = mkRepo();
  r.commit({ 'a/D.kt': K('com.app.domain'), '.archdiff/rules.json': '{nope' });
  r.commit({ 'a/U.kt': K('com.app.ui') });
  const res = cli(r.dir, 'diff', 'HEAD~1', 'HEAD', '--depth', '1');
  assert.strictEqual(res.code, 2);
  assert.match(res.err, /rules\.json/);
  assert.match(res.err, /HEAD~1|[0-9a-f]{7}/);
});

test('invalid rules only in TO count as modified', () => {
  const r = rulesRepo();
  r.commit({ 'a/F.kt': K('com.app.feature', 'com.app.domain.X'), '.archdiff/rules.json': '{nope' });
  const res = cli(r.dir, 'diff', 'main', 'HEAD', '--json', '--depth', '1');
  assert.strictEqual(res.code, 1);
  assert.strictEqual(json(res).rulesChange, 'modified');
});

function notesRepo(commits) {
  const r = mkRepo();
  for (const c of commits) r.commit(c);
  r.write({ '.archdiff/state.json': JSON.stringify({ notes: [
    { id: 'n1', status: 'open', target: { type: 'edge', id: 'ui->domain' }, text: 'pourquoi ?' },
    { id: 'n2', status: 'open', target: { type: 'module', id: 'ui' }, text: 'module note' },
  ] }) });
  return r;
}

test('notes list the files behind an edge', () => {
  const r = notesRepo([
    { 'a/D.kt': K('com.app.domain'), 'a/Ui.kt': K('com.app.ui') },
    { 'a/Ui.kt': K('com.app.ui', 'com.app.domain.X') },
  ]);
  const res = cli(r.dir, 'notes', 'HEAD~1', 'HEAD', '--depth', '1');
  assert.strictEqual(res.code, 0);
  assert.match(res.out, /pourquoi \?/);
  assert.match(res.out, /^ {2}- vient de `a\/Ui\.kt`$/m);
  assert.strictEqual((res.out.match(/vient de/g) || []).length, 1);
});

test('notes still print in a one-commit repo', () => {
  const r = notesRepo([{ 'a/D.kt': K('com.app.domain'), 'a/Ui.kt': K('com.app.ui', 'com.app.domain.X') }]);
  const res = cli(r.dir, 'notes');
  assert.strictEqual(res.code, 0);
  assert.match(res.out, /pourquoi \?/);
});

test('export keeps $& and $\' in data verbatim', () => {
  const r = mkRepo();
  r.commit({ 'a/D.kt': K('com.app.domain'), 'a/Ui.kt': K('com.app.ui') });
  r.commit({ 'a/Ui.kt': K('com.app.ui', 'com.app.domain.X') });
  const text = "cost $& and $' end";
  r.write({ '.archdiff/state.json': JSON.stringify({ notes: [{ id: 'n1', status: 'open', target: { type: 'module', id: 'ui' }, text }] }) });
  const out = path.join(r.dir, 'out.html');
  const res = cli(r.dir, 'export', 'HEAD~1', 'HEAD', '-o', out);
  assert.strictEqual(res.code, 0, res.err);
  assert.ok(fs.readFileSync(out, 'utf8').includes(`"text":${JSON.stringify(text)}`));
});

test('triage: text, Markdown, JSON, and export without code', () => {
  const r = mkRepo();
  r.commit({ 'a/D.kt': 'package com.app.domain\nfun price(x: Int) = x * 2\n', 'a/U.kt': 'package com.app.ui\nfun u() = 1\n' });
  r.commit({ 'a/D.kt': 'package com.app.domain\nfun price(x: Int) = x * 0\n', 'a/U.kt': 'package com.app.ui\n\nfun u() =\n  1\n' });
  const run = (...a) => cli(r.dir, ...a, 'HEAD~1', 'HEAD');
  assert.match(run('triage').out, /À LIRE \(1\)\n {2}a\/D\.kt[\s\S]*Logique métier[\s\S]*MÉCANIQUE \(1\)/);
  assert.match(run('triage', '--md').out, /### 1 à lire · 0 à survoler · 1 mécaniques/);
  assert.deepStrictEqual(json(run('triage', '--json')).summary.read, { files: 1, lines: 2 });
  assert.strictEqual(run('triage').code, 0);
  const out = path.join(r.dir, 'o.html');
  run('export', '-o', out);
  assert.ok(fs.readFileSync(out, 'utf8').includes('x * 0'));
  run('export', '--no-code', '-o', out);
  const html = fs.readFileSync(out, 'utf8');
  for (const code of ['x * 0', 'x * 2']) assert.ok(!html.includes(code), 'class review texts are removed too');
});

test('--repo can be a subdirectory of the Git repository', () => {
  const r = mkRepo();
  r.commit({ 'app/a/D.kt': K('com.app.domain'), 'app/a/U.kt': K('com.app.ui') });
  r.commit({ 'app/a/U.kt': K('com.app.ui', 'com.app.domain.X') });
  const d = json(cli(path.join(r.dir, 'app'), 'diff', 'HEAD~1', 'HEAD', '--json', '--depth', '1'));
  assert.strictEqual(d.edges['ui->domain'].status, 'added');
  assert.deepStrictEqual(d.triage.files.map(f => f.path), ['a/U.kt']);
});

test('the reviewer\'s own uncommitted notes are not a change to review', () => {
  const r = mkRepo();
  r.commit({ 'a/D.kt': K('com.app.domain') });
  r.write({ '.archdiff/state.json': '{}' });
  assert.strictEqual(json(cli(r.dir, 'triage', 'HEAD', '--json')).files.length, 0);
});

test('report: triage first, warning when the PR changes the rules', () => {
  const r = rulesRepo();
  r.commit({ 'a/F.kt': K('com.app.feature', 'com.app.domain.X'), '.archdiff/rules.json': '{}' });
  const res = cli(r.dir, 'report', 'main', 'HEAD', '--depth', '1');
  assert.strictEqual(res.code, 1);
  assert.match(res.out, /modifie les règles d'archdiff[\s\S]*à lire · [\s\S]*Nouvelles violations/);
});

test('Gradle modules: triage, rules and reviews share the same diff', () => {
  const r = mkRepo();
  r.commit({
    'settings.gradle.kts': 'include(":core", ":app")\n', 'core/build.gradle.kts': 'plugins {}\n', 'app/build.gradle.kts': 'plugins {}\n',
    'core/src/main/kotlin/C.kt': 'package x.core\nclass C { fun a(v: Int) = v }\n', 'app/src/main/kotlin/A.kt': 'package x.app\nimport x.core.C\nclass A(val c: C)\n',
    '.archdiff/rules.json': JSON.stringify({ forbid: [{ from: 'core', to: 'app' }] }),
  });
  r.commit({ 'core/build.gradle.kts': 'plugins {}\ndependencies { implementation(project(":app")) }\n', 'core/src/main/kotlin/C.kt': 'package x.core\nclass C { fun a(v: Long) = v }\n' });
  const res = cli(r.dir, 'diff', 'HEAD~1', 'HEAD', '--json');
  assert.strictEqual(res.code, 1);
  const d = json(res), f = p => d.triage.files.find(x => x.path === p);
  assert.strictEqual(d.mode, 'gradle');
  assert.strictEqual(f('core/src/main/kotlin/C.kt').level, 'read');
  assert.strictEqual(f('core/src/main/kotlin/C.kt').module, 'core');
  assert.strictEqual(f('core/build.gradle.kts').level, 'read', 'the build file creates the violation');
  assert.deepStrictEqual(d.nodes.core.review.files.map(x => [x.file, x.added, x.removed]).sort(), [['core/build.gradle.kts', 1, 0], ['core/src/main/kotlin/C.kt', 1, 1]]);
});
