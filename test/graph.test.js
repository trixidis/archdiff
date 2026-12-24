'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { extractGraph, diffGraphs } = require('../src/graph');

function repoWith(commits) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  for (const files of commits) {
    for (const [f, src] of Object.entries(files)) {
      const p = path.join(dir, f);
      if (src === null) { fs.rmSync(p); continue; }
      fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, src);
    }
    git('add', '-A'); git('commit', '-qm', 'c');
  }
  return dir;
}

const K = (pkg, ...imports) => `package ${pkg}\n\n${imports.map(i => `import ${i}`).join('\n')}\n\nclass X\n`;

test('builds a package graph from imports', () => {
  const repo = repoWith([{
    'src/main/kotlin/a/Ui.kt': K('com.app.ui.home', 'com.app.domain.usecase.GetThing'),
    'src/main/kotlin/a/Uc.kt': K('com.app.domain.usecase', 'com.app.domain.model.Thing'),
    'src/main/kotlin/a/M.kt': K('com.app.domain.model'),
  }]);
  const g = extractGraph({ repo, rev: 'HEAD' });
  assert.strictEqual(g.root, 'com.app');
  assert.deepStrictEqual(Object.keys(g.nodes).sort(), ['domain.model', 'domain.usecase', 'ui.home']);
  assert.deepStrictEqual(Object.keys(g.edges).sort(), ['domain.usecase->domain.model', 'ui.home->domain.usecase']);
});

test('diff flags new edges and rule violations', () => {
  const repo = repoWith([
    { 'a/D.kt': K('com.app.domain'), 'a/U.kt': K('com.app.ui', 'com.app.domain.Thing') },
    { 'a/D.kt': K('com.app.domain', 'com.app.ui.Screen') },
  ]);
  const opts = { repo, depth: 1 };
  const d = diffGraphs(extractGraph({ ...opts, rev: 'HEAD~1' }), extractGraph({ ...opts, rev: 'HEAD' }),
    { forbid: [{ from: 'domain*', to: 'ui*' }] });
  assert.strictEqual(d.edges['domain->ui'].status, 'added');
  assert.strictEqual(d.edges['ui->domain'].status, 'unchanged');
  const kinds = d.violations.map(v => v.rule).sort();
  assert.deepStrictEqual(kinds, ['cycle', 'domain* ↛ ui*']);
  assert.ok(d.violations.every(v => v.new));
});

test('removed module and edge are reported', () => {
  const repo = repoWith([
    { 'a/A.kt': K('com.app.a', 'com.app.b.B'), 'a/B.kt': K('com.app.b'), 'a/C.kt': K('com.app.c') },
    { 'a/A.kt': K('com.app.a'), 'a/B.kt': null },
  ]);
  const opts = { repo, depth: 1, root: 'com.app' };
  const d = diffGraphs(extractGraph({ ...opts, rev: 'HEAD~1' }), extractGraph({ ...opts, rev: 'HEAD' }), {});
  assert.strictEqual(d.nodes.b.status, 'removed');
  assert.strictEqual(d.edges['a->b'].status, 'removed');
  assert.strictEqual(d.stats.nodesRemoved, 1);
});

test('review lists member-level changes inside a modified module', () => {
  const repo = repoWith([
    { 'a/V.kt': 'package com.app.ui\n\nclass V(val a: Int) {\n    fun keep() = 1\n    fun edit() { println(1) }\n    fun sig(x: Int) {}\n    fun gone() {}\n}\n', 'a/D.kt': K('com.app.domain') },
    { 'a/V.kt': 'package com.app.ui\n\nclass V(val a: Int, val b: String) {\n    fun keep() = 1\n    fun edit() { println(2) }\n    fun sig(x: Long) {}\n    fun fresh() {}\n}\n' },
  ]);
  const opts = { repo, depth: 1, root: 'com.app' };
  const d = diffGraphs(extractGraph({ ...opts, rev: 'HEAD~1' }), extractGraph({ ...opts, rev: 'HEAD' }), {});
  assert.strictEqual(d.nodes.ui.status, 'changed');
  assert.strictEqual(d.nodes.domain.review, null);
  const v = d.nodes.ui.review.classes.find(c => c.name === 'V');
  const st = Object.fromEntries(v.members.map(m => [m.name, m.status]));
  assert.deepStrictEqual(st, { a: 'unchanged', b: 'added', keep: 'unchanged', edit: 'body', sig: 'signature', fresh: 'added', gone: 'removed' });
  assert.match(v.members.find(m => m.name === 'edit').before, /println\(1\)/);
  assert.deepStrictEqual(d.nodes.ui.review.counts, { added: 2, removed: 1, modified: 2 });
});

test('public API changes: breaking vs additive, internal ignored, blast radius', () => {
  const repo = repoWith([
    {
      'a/Api.kt': 'package com.app.core\n\nclass Api {\n    fun keep() = 1\n    fun change(x: Int) = x\n    internal fun hidden() = 1\n    private fun secret() = 1\n}\n\ninternal class Impl {\n    fun anything() = 1\n}\n',
      'a/Ui.kt': 'package com.app.ui\n\nimport com.app.core.Api\n\nclass Ui(val api: Api)\n',
      'a/Shell.kt': 'package com.app.shell\n\nimport com.app.ui.Ui\n\nclass Shell(val ui: Ui)\n',
    },
    {
      'a/Api.kt': 'package com.app.core\n\nclass Api {\n    fun keep() = 2\n    fun change(x: Long) = x\n    fun added() = 1\n    internal fun hidden(y: Int) = y\n    private fun secret2() = 1\n}\n\ninternal class Impl {\n    fun anythingElse() = 1\n}\n',
    },
  ]);
  const opts = { repo, depth: 1, root: 'com.app', by: 'package' };
  const d = diffGraphs(extractGraph({ ...opts, rev: 'HEAD~1' }), extractGraph({ ...opts, rev: 'HEAD' }), {});
  const items = d.nodes.core.review.api.map(i => [i.member || i.clsName, i.change, i.breaking]);
  assert.deepStrictEqual(items, [['change', 'changed', true], ['added', 'added', false]]);
  assert.deepStrictEqual(d.nodes.core.api.dependents, ['ui']);
  assert.deepStrictEqual(d.nodes.core.api.transitive, ['shell', 'ui']);
  assert.deepStrictEqual(d.nodes.core.api.users, { ui: ['Api'] });
  assert.strictEqual(d.stats.apiBreakingModules, 1);
});

const opts1 = { depth: 1, root: 'com.app' };
const diffRevs = (repo, a, b) => diffGraphs(extractGraph({ repo, ...opts1, rev: a }), extractGraph({ repo, ...opts1, rev: b }), {});

test('body-only edit marks the module changed without edge changes', () => {
  const repo = repoWith([
    { 'a/A.kt': K('com.app.a', 'com.app.b.B'), 'a/B.kt': K('com.app.b'), 'a/C.kt': K('com.app.c') },
    { 'a/A.kt': K('com.app.a', 'com.app.b.B') + '// edit\n' },
  ]);
  const d = diffRevs(repo, 'HEAD~1', 'HEAD');
  assert.strictEqual(d.nodes.a.status, 'changed');
  assert.deepStrictEqual(d.nodes.a.filesModified, ['a/A.kt']);
  assert.strictEqual(d.nodes.b.status, 'unchanged');
  assert.deepStrictEqual(d.nodes.b.filesModified, []);
  assert.strictEqual(d.stats.filesModified, 1);
  assert.ok(!('hashes' in d.nodes.a));
  assert.ok(Object.values(d.edges).every(e => e.status === 'unchanged'));
});

test('uncommitted body edit is seen with WORKTREE as target', () => {
  const repo = repoWith([{ 'a/A.kt': K('com.app.a'), 'a/B.kt': K('com.app.b') }]);
  fs.writeFileSync(path.join(repo, 'a/A.kt'), K('com.app.a') + '// wip\n');
  const d = diffRevs(repo, 'HEAD', 'WORKTREE');
  assert.strictEqual(d.nodes.a.status, 'changed');
  assert.deepStrictEqual(d.nodes.a.filesModified, ['a/A.kt']);
  assert.strictEqual(d.nodes.b.status, 'unchanged');
});

test('CRLF checkout does not count as a modification', () => {
  const repo = repoWith([{ 'a/A.kt': K('com.app.a') }]);
  fs.writeFileSync(path.join(repo, 'a/A.kt'), K('com.app.a').replace(/\n/g, '\r\n'));
  assert.strictEqual(diffRevs(repo, 'HEAD', 'WORKTREE').nodes.a.status, 'unchanged');
});

test('non-ASCII file names are kept', () => {
  const repo = repoWith([{ 'a/Été.kt': K('com.app.a') }]);
  assert.deepStrictEqual(extractGraph({ repo, ...opts1, rev: 'HEAD' }).nodes.a.files, ['a/Été.kt']);
  assert.deepStrictEqual(extractGraph({ repo, ...opts1, rev: 'WORKTREE' }).nodes.a.files, ['a/Été.kt']);
});

test('import variants: comments, semicolon, backticks, wildcard, alias', () => {
  const src = [
    'package com.app.`in`', '',
    'import com.app.ui.U // tmp',
    'import com.app.dom.D /* tmp */',
    'import com.app.s.S;',
    'import com.app.`in`.X',
    'import com.app.w.*',
    'import com.app.al.Z as ZZ',
    'import com.app.nl.N', '',
  ].join('\n');
  const repo = repoWith([{
    'a/S.kt': src,
    'a/U.kt': K('com.app.ui'), 'a/D.kt': K('com.app.dom'), 'a/Sc.kt': K('com.app.s'),
    'a/W.kt': K('com.app.w'), 'a/Z.kt': K('com.app.al'), 'a/N.kt': K('com.app.nl'),
  }]);
  const g = extractGraph({ repo, ...opts1, rev: 'HEAD' });
  assert.ok(g.nodes.in);
  assert.deepStrictEqual(Object.keys(g.edges).filter(k => k.startsWith('in->')).sort(),
    ['in->al', 'in->dom', 'in->nl', 'in->s', 'in->ui', 'in->w']);
});
