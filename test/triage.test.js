'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { analyze, sameTokens } = require('../src/lexer');
const { extractGraph, diffGraphs, readKotlin, WORKTREE } = require('../src/graph');
const { listChanges } = require('../src/changes');
const { triage } = require('../src/triage');

const SRC = 'app/src/main/kotlin/', TST = 'app/src/test/kotlin/';

/** Commits `before`, applies `after` (null deletes), returns { path: triaged file }. */
function run(before, after, { config, rules = {}, commit = true, trusted } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-tri-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  const write = files => { for (const [f, src] of Object.entries(files)) { const p = path.join(dir, f); if (src === null) { fs.rmSync(p); continue; } fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, src); } };
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  write({ '.gitattributes': '', ...before }); git('add', '-A'); git('commit', '-qm', 'a');
  write(after);
  if (commit) { git('add', '-A'); git('commit', '-qm', 'b'); }
  const from = commit ? 'HEAD~1' : 'HEAD', to = commit ? 'HEAD' : WORKTREE;
  const b = readKotlin(dir, from), a = readKotlin(dir, to);
  const gb = extractGraph({ repo: dir, rev: to, kotlin: a, root: 'app' }), ga = extractGraph({ repo: dir, rev: from, kotlin: b, root: 'app' });
  const t = triage({ changes: listChanges(dir, from, to), before: b, after: a, diff: diffGraphs(ga, gb, rules), config, trusted });
  return Object.assign(Object.fromEntries(t.files.map(f => [f.path, f])), { $: t });
}
const codes = f => f.reasons.map(r => r.code);
/** One file, edited in a neutral package. */
const edit = (a, b, opts, name = 'misc/Tool.kt') => run({ [SRC + name]: a }, { [SRC + name]: b }, opts)[SRC + name];
const eq = (a, b) => sameTokens(analyze(a).canon, analyze(b).canon);

// ---------- lexer ----------
test('layout does not matter, meaning does', () => {
  assert.ok(eq('fun a(x: Int, y: Int) = x', 'fun a(\n    x: Int,\n    y: Int,\n) = x'));
  assert.ok(eq('val a = b\n  .c()\n  ?.d()', 'val a = b.c()?.d()'));
  assert.ok(!eq('val a = b - c', 'val a = b\n- c'), 'a newline before - ends the statement');
  assert.ok(!eq('fun a() { return x }', 'fun a() { return\nx }'), 'a newline after return returns Unit');
  assert.ok(!eq('val a = b(c)', 'val a = b\n(c)'));
  assert.ok(!eq('val a = "x y"', 'val a = "x  y"'), 'spaces in strings count');
  assert.ok(!eq('fun f() = l.map { return@map 1 }', 'fun f() = l.map { return @map 1 }'));
});

test('strings, templates and nested comments are lexed', () => {
  const a = analyze('package a\nval x = "${if (b) "}" else "{"} // no"\n/* a /* b */ c */ val y = """ "q" ${z("\\"")} """\nval c = \'"\'\nval d = 1..2');
  assert.strictEqual(a.broken, false);
  assert.deepStrictEqual(a.decls.map(d => d.name), ['x', 'y', 'c', 'd']);
  assert.strictEqual(analyze('val x = "open').broken, true);
});

test('declarations: bodies are skipped, headers are complete', () => {
  const a = analyze(`package a
internal data class Order(val id: Int = 3) : Base<Int>() {
  private var z = object : Foo { fun hidden() {} }
  suspend fun <T> List<T>.go(f: (Int) -> T): T = TODO()
  fun a() { fun inner() {}; val c = 1 }
  companion object { const val MAX = 5 }
}
class Empty
@Composable
fun Screen(vm: VM,) {}
fun interface Cb { fun on(x: Int) }`);
  assert.deepStrictEqual(a.decls.map(d => d.path), ['Order', 'Order.z', 'Order.go', 'Order.a', 'Order.Companion', 'Order.Companion.MAX', 'Empty', 'Screen', 'Cb', 'Cb.on']);
  assert.strictEqual(a.decls[2].sig, 'suspend fun<T>List<T>.go(f:(Int)->T):T');
  assert.strictEqual(a.decls.find(d => d.name === 'Screen').sig, 'fun Screen(vm:VM)');
});

// ---------- mechanical: proven ----------
test('formatting and comments are mechanical', () => {
  assert.strictEqual(edit('package app.misc\nfun a(x: Int) = x\n', 'package app.misc\n\nfun a(\n  x: Int,\n) = x\n').level, 'mechanical');
  const c = edit('package app.misc\nfun a() = 1\n', 'package app.misc\n/** Doc. */\nfun a() = 1 // one\n');
  assert.strictEqual(c.level, 'mechanical');
  assert.deepStrictEqual(codes(c), ['comments']);
});

test('a project-wide rename is mechanical everywhere, imports included', () => {
  const r = run({
    [SRC + 'a/Foo.kt']: 'package app.a\nclass Foo { fun go() = 1 }\n',
    [SRC + 'b/Use.kt']: 'package app.b\nimport app.a.Foo\nfun use(f: Foo) = f.go()\n',
  }, {
    [SRC + 'a/Foo.kt']: null, [SRC + 'a/Bar.kt']: 'package app.a\nclass Bar { fun run() = 1 }\n',
    [SRC + 'b/Use.kt']: 'package app.b\nimport app.a.Bar\nfun use(f: Bar) = f.run()\n',
  });
  assert.strictEqual(r[SRC + 'b/Use.kt'].level, 'mechanical');
  assert.strictEqual(r[SRC + 'a/Bar.kt'].level, 'mechanical');
});

test('a move with its import updates is mechanical', () => {
  const body = 'class Foo { fun go(x: Int) = if (x > 1) x else 0 }\n';
  const r = run({ [SRC + 'a/Foo.kt']: 'package app.a\n' + body, [SRC + 'b/Use.kt']: 'package app.b\nimport app.a.Foo\nfun use(f: Foo) = f.go(1)\n' },
    { [SRC + 'a/Foo.kt']: null, [SRC + 'c/Foo.kt']: 'package app.c\n' + body, [SRC + 'b/Use.kt']: 'package app.b\nimport app.c.Foo\nfun use(f: Foo) = f.go(1)\n' });
  assert.strictEqual(r[SRC + 'c/Foo.kt'].level, 'mechanical');
  assert.strictEqual(r[SRC + 'c/Foo.kt'].oldPath, SRC + 'a/Foo.kt');
  assert.strictEqual(r[SRC + 'b/Use.kt'].level, 'mechanical');
});

test('an uncommitted move is recognised', () => {
  const body = 'class Foo { fun go(x: Int) = x + 1 }\n';
  const r = run({ [SRC + 'a/Foo.kt']: 'package app.a\n' + body }, { [SRC + 'a/Foo.kt']: null, [SRC + 'c/Foo.kt']: 'package app.c\n' + body }, { commit: false });
  assert.strictEqual(r[SRC + 'c/Foo.kt'].level, 'mechanical');
  assert.strictEqual(r.$.files.length, 1);
});

// ---------- traps: look mechanical, are not ----------
test('switching to another existing function is not a rename', () => {
  const f = edit('package app.misc\nfun allow() = true\nfun deny() = false\nfun a() = allow()\n', 'package app.misc\nfun allow() = true\nfun deny() = false\nfun a() = deny()\n');
  assert.notStrictEqual(f.level, 'mechanical');
});

test('swapping two names is not a rename', () => {
  const f = edit('package app.misc\nfun a(x: Int, y: Int) = x - y\n', 'package app.misc\nfun a(x: Int, y: Int) = y - x\n');
  assert.notStrictEqual(f.level, 'mechanical');
});

test('an import that silently points elsewhere must be read', () => {
  const base = { [SRC + 'a/Client.kt']: 'package app.a\nclass Client\n', [SRC + 'b/Client.kt']: 'package app.b\nclass Client\n', [SRC + 'c/Use.kt']: 'package app.c\nimport app.a.Client\nfun use() = Client()\n' };
  const f = run(base, { [SRC + 'c/Use.kt']: 'package app.c\nimport app.b.Client\nfun use() = Client()\n' })[SRC + 'c/Use.kt'];
  assert.strictEqual(f.level, 'read');
  assert.strictEqual(f.reasons[0].code, 'rebound');
});

test('renaming a serialized field changes the format', () => {
  const f = edit('package app.misc\n@Serializable\ndata class Dto(\n  val a: Int) { val userName = 1 }\n', 'package app.misc\n@Serializable\ndata class Dto(\n  val a: Int) { val login = 1 }\n');
  assert.strictEqual(f.level, 'read');
  assert.ok(codes(f).includes('persisted'));
});

test('a new file cannot declare itself generated', () => {
  const src = '// @generated DO NOT EDIT\npackage app.misc\nfun a() { runBlocking { } }\n';
  assert.strictEqual(run({ 'x.md': 'x' }, { [SRC + 'misc/G.kt']: src })[SRC + 'misc/G.kt'].level, 'read');
});

test('invisible characters are flagged, even in a comment', () => {
  const f = edit('package app.misc\nfun a() = 1\n', 'package app.misc\n// ok \u202E gnp\nfun a() = 1\n');
  assert.strictEqual(f.level, 'read');
  assert.strictEqual(f.reasons[0].code, 'invisible');
});

test('an import-only change that breaks a rule must be read', () => {
  const f = run({ [SRC + 'ui/S.kt']: 'package app.ui\nclass S\n', [SRC + 'data/D.kt']: 'package app.data\nclass D\n' },
    { [SRC + 'data/D.kt']: 'package app.data\nimport app.ui.S\nclass D\n' }, { rules: { forbid: [{ from: 'data*', to: 'ui*' }] } })[SRC + 'data/D.kt'];
  assert.strictEqual(f.level, 'read');
  assert.strictEqual(f.reasons[0].code, 'violation');
});

// ---------- read ----------
test('domain logic must be read, a new plain model can be skimmed', () => {
  assert.strictEqual(edit('package app.domain\nfun price(x: Int) = x * 2\n', 'package app.domain\nfun price(x: Int) = x * 0\n', {}, 'domain/Price.kt').level, 'read');
  assert.strictEqual(run({ 'x.md': 'x' }, { [SRC + 'domain/M.kt']: 'package app.domain\ndata class M(val a: Int)\n' })[SRC + 'domain/M.kt'].level, 'skim');
});

test('a changed signature reports its users, inside and outside the diff', () => {
  const f = run({
    [SRC + 'a/A.kt']: 'package app.a\nclass A { fun go(x: Int) = x }\n',
    [SRC + 'b/B.kt']: 'package app.b\nimport app.a.A\nfun b(a: A) = a.go(1)\n',
    [SRC + 'b/C.kt']: 'package app.b\nimport app.a.A\nfun c(a: A) = a.toString()\n',
  }, { [SRC + 'a/A.kt']: 'package app.a\nclass A { fun go(x: Long) = x }\n', [SRC + 'b/B.kt']: 'package app.b\nimport app.a.A\nfun b(a: A) = a.go(1L)\n' })[SRC + 'a/A.kt'];
  assert.strictEqual(f.level, 'read');
  assert.deepStrictEqual(f.api.changed[0], { path: 'A.go', kind: 'fun', before: 'fun go(x:Int)', after: 'fun go(x:Long)' });
  assert.deepStrictEqual(f.usedBy, [SRC + 'b/B.kt', SRC + 'b/C.kt']);
  assert.strictEqual(f.outside, 1);
});

test('an untested condition is read, the same one with a test is skimmed', () => {
  const a = 'package app.misc\nclass T { fun f(x: Int) = if (x > 1) 1 else 2 }\n', b = a.replace('x > 1', 'x >= 1');
  assert.strictEqual(edit(a, b).level, 'read');
  const t = 'package app.misc\nclass TTest { @Test fun f() { assertEquals(1, T().f(2)) } }\n';
  const r = run({ [SRC + 'misc/T.kt']: a, [TST + 'misc/TTest.kt']: t }, { [SRC + 'misc/T.kt']: b, [TST + 'misc/TTest.kt']: t.replace('T().f(2)) }', 'T().f(2)) }\n @Test fun g() { assertEquals(1, T().f(1)) }') });
  assert.strictEqual(r[SRC + 'misc/T.kt'].level, 'skim');
  assert.strictEqual(r[TST + 'misc/TTest.kt'].level, 'skim');
});

test('weakened tests must be read', () => {
  const t = 'package app.misc\nclass T {\n @Test fun f() { assertEquals(1, go()); assertTrue(x) }\n @Test fun g() { assertEquals(2, go()) }\n}\n';
  const one = after => run({ [TST + 'T.kt']: t }, { [TST + 'T.kt']: after })[TST + 'T.kt'];
  for (const [after, code] of [
    [t.replace('assertEquals(2', 'assertEquals(3'), 'expectation-changed'],
    [t.replace('; assertTrue(x)', ''), 'tests-weakened'],
    [t.replace(' @Test fun g', ' @Ignore @Test fun g'), 'tests-weakened'],
    [null, 'tests-weakened'],
  ]) { const f = one(after); assert.strictEqual(f.level, 'read'); assert.ok(codes(f).includes(code), codes(f).join()); }
});

test('risky lines are named', () => {
  const base = 'package app.misc\nfun a(x: Int) {\n  require(x > 0)\n  go()\n}\n';
  for (const [b, code] of [
    [base.replace('  require(x > 0)\n', ''), 'guard-removed'],
    [base.replace('go()', 'try { go() } catch (e: Exception) { }'), 'swallowed'],
    [base.replace('go()', 'GlobalScope.launch { go() }'), 'coroutine'],
    [base.replace('go()', 'open("http://example.com")'), 'cleartext'],
    [base.replace('go()', 'val apiKey = "sk_live_123456"'), 'secret'],
    [base.replace('go()', 'TODO("later")'), 'unfinished'],
  ]) { const f = edit(base, b); assert.strictEqual(f.level, 'read', code); assert.ok(codes(f).includes(code), `${code}: ${codes(f)}`); }
  // Moving a guard is not removing it.
  assert.ok(!codes(edit(base, base.replace('  require(x > 0)\n  go()\n', '  go()\n  require(x > 0)\n'))).includes('guard-removed'));
  // Generics are not comparisons.
  assert.ok(!codes(edit('package app.misc\nval a = f<Int>()\n', 'package app.misc\nval a = f<Long>()\n')).includes('control-flow'));
});

test('non-Kotlin files', () => {
  const r = run({ 'app/build.gradle.kts': 'dependencies {\n}\n', 'README.md': 'a\n', 'gradle.properties': 'a=1\n', 'scripts/x.py': 'a\n' }, {
    'app/build.gradle.kts': 'dependencies {\n  implementation("com.evil:lib:1.0")\n  implementation(project(":core"))\n}\n',
    'README.md': 'b\n', 'gradle.properties': 'a=2\n', 'scripts/x.py': 'b\n', '.github/workflows/ci.yml': 'x\n', 'app/src/main/AndroidManifest.xml': '<m/>\n', 'CLAUDE.md': 'x\n', 'db/1.sqm': 'x\n', 'weird.xyz': 'x\n',
  });
  const lv = Object.fromEntries(r.$.files.map(f => [f.path, f.level]));
  assert.deepStrictEqual(lv, {
    'app/build.gradle.kts': 'read', 'scripts/x.py': 'read', '.github/workflows/ci.yml': 'read', 'app/src/main/AndroidManifest.xml': 'read', 'db/1.sqm': 'read',
    'gradle.properties': 'skim', 'CLAUDE.md': 'skim', 'weird.xyz': 'skim', 'README.md': 'mechanical',
  });
  assert.ok(!r['app/build.gradle.kts'].reasons.some(x => /project/.test(x.text)));
});

// ---------- config, output ----------
test('rules can force reading, or declare generated code when trusted', () => {
  const a = 'package app.misc\nfun a() = "x"\n', b = 'package app.misc\nfun a() = "y"\n';
  assert.strictEqual(edit(a, b).level, 'skim');
  assert.strictEqual(edit(a, b, { config: { read: ['*/misc/*'] } }).level, 'read');
  assert.strictEqual(edit(a, b, { config: { generated: ['*/misc/*'] } }).level, 'mechanical');
  assert.strictEqual(edit(a, b, { config: { generated: ['*/misc/*'] }, trusted: false }).level, 'skim');
});

test('every changed file is listed once, with a reason, whatever its name', () => {
  const r = run({ 'a b.txt': 'x\n', 'é.kt': 'package app.x\nclass E\n', 'bin.dat': 'a\0b' }, { 'a b.txt': 'diff --git a/x b/x\n@@ -1 +1 @@\n', 'é.kt': 'package app.x\nclass E { val a = 1 }\n', 'bin.dat': 'a\0c', 'new\tfile.txt': 'x' });
  assert.deepStrictEqual(r.$.files.map(f => f.path).sort(), ['a b.txt', 'bin.dat', 'new\tfile.txt', 'é.kt'].sort());
  assert.ok(r.$.files.every(f => f.reasons.length && f.fingerprint));
  assert.strictEqual(r['a b.txt'].added, 2);
  assert.strictEqual(r['bin.dat'].binary, true);
  assert.strictEqual(r.$.summary.total.files, 4);
});

test('the fingerprint follows the changed lines, not their position', () => {
  const pad = 'package app.misc\n' + 'val a = 1\n'.repeat(3);
  const x = edit(pad + 'fun f() = "x"\n', pad + 'fun f() = "y"\n'), y = edit('\n\n' + pad + 'fun f() = "x"\n', '\n\n' + pad + 'fun f() = "y"\n');
  assert.strictEqual(x.fingerprint, y.fingerprint);
  assert.notStrictEqual(x.fingerprint, edit(pad + 'fun f() = "x"\n', pad + 'fun f() = "z"\n').fingerprint);
});
