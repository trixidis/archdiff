'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseSettings, parseBuildDeps, accessorOf } = require('../src/gradle');
const { extractGraph, diffGraphs } = require('../src/graph');

test('settings: include forms, comments, includeBuild and projectDir', () => {
  const mods = parseSettings(`
    includeBuild("build-logic")
    include(":app")
    include(":core:data", ":core:model")
    include ':feature:foo:impl'
    // include(":old")
    include("legacy")
    project(":legacy").projectDir = file("libs/legacy-module")
  `);
  assert.deepStrictEqual(mods.map(m => [m.path, m.dir]), [
    [':app', 'app'], [':core:data', 'core/data'], [':core:model', 'core/model'], [':feature:foo:impl', 'feature/foo/impl'], [':legacy', 'libs/legacy-module'],
  ]);
});

test('build files: project() and type-safe accessors, test configurations flagged', () => {
  const known = new Set([':core:data', ':core:data-test', ':feature:foo:api']);
  const byAcc = new Map([...known].map(p => [accessorOf(p), p]));
  const deps = parseBuildDeps(`
    dependencies {
      implementation(project(":core:data"))
      api(projects.feature.foo.api)
      testImplementation(projects.core.dataTest)
      // implementation(project(":nope"))
      implementation project(':core:data')
    }`, byAcc, known);
  assert.deepStrictEqual(deps.map(d => [d.config, d.to, d.test]), [
    ['implementation', ':core:data', false], ['implementation', ':core:data', false], ['api', ':feature:foo:api', false], ['testImplementation', ':core:data-test', true],
  ]);
});

test('gradle graph: files go to their module, imports resolve by declared symbol', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archdiff-g-'));
  const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  w('settings.gradle.kts', 'include(":app", ":lib:a", ":lib:b")\n');
  w('lib/a/build.gradle.kts', '');
  w('lib/a/src/main/kotlin/A.kt', 'package x.shared\n\nclass A\nfun helper() = 1\n');
  w('lib/b/build.gradle.kts', 'dependencies { implementation(project(":lib:a")) }\n');
  // Same package as lib:a: only the symbol tells which module an import points to.
  w('lib/b/src/main/kotlin/B.kt', 'package x.shared\n\nclass B\n');
  w('app/build.gradle.kts', 'dependencies { implementation(projects.lib.b) }\n');
  w('app/src/main/kotlin/Main.kt', 'package x.app\n\nimport x.shared.B\nimport x.shared.helper\n\nclass Main\n');
  w('app/src/test/kotlin/MainTest.kt', 'package x.app\n\nimport x.shared.A\n\nclass MainTest\n');
  git('add', '-A'); git('commit', '-qm', 'c1');
  w('lib/b/build.gradle.kts', 'dependencies { }\n');
  git('add', '-A'); git('commit', '-qm', 'c2');
  const g = extractGraph({ repo: dir, rev: 'HEAD~1' });
  assert.strictEqual(g.mode, 'gradle');
  assert.deepStrictEqual(Object.keys(g.nodes).sort(), ['app', 'lib:a', 'lib:b']);
  assert.deepStrictEqual(g.nodes['app'].files, ['app/src/main/kotlin/Main.kt']);
  const e = Object.fromEntries(Object.values(g.edges).map(x => [x.id, [x.weight, x.gradle]]));
  assert.deepStrictEqual(e, { 'app->lib:b': [1, true], 'app->lib:a': [1, false], 'lib:b->lib:a': [0, true] });
  const d = diffGraphs(g, extractGraph({ repo: dir, rev: 'HEAD', by: 'gradle' }), {});
  assert.strictEqual(d.edges['lib:b->lib:a'].status, 'removed');
  assert.strictEqual(d.nodes['lib:b'].status, 'changed');
  assert.deepStrictEqual(d.nodes['lib:b'].review.files.map(f => f.file), ['lib/b/build.gradle.kts']);
});
