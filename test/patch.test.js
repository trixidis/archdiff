'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseUnified } = require('../src/patch');

test('parses git unified diff with line numbers on both sides', () => {
  const diff = [
    'diff --git a/A.kt b/A.kt', 'index 1..2 100644', '--- a/A.kt', '+++ b/A.kt',
    '@@ -3,4 +3,5 @@ class A {', '     val x = 1', '-    fun f() = 1', '+    fun f() = 2', '+    fun g() = 3', '     val y = 2', '\\ No newline at end of file',
    'diff --git a/B.kt b/B.kt', 'deleted file mode 100644', '--- a/B.kt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-package b', '-class B',
  ].join('\n');
  const f = parseUnified(diff);
  assert.deepStrictEqual(Object.keys(f), ['A.kt', 'B.kt']);
  assert.strictEqual(f['A.kt'].added, 2);
  assert.strictEqual(f['A.kt'].removed, 1);
  const lines = f['A.kt'].hunks[0].lines;
  assert.deepStrictEqual(lines.map(l => [l.t, l.o, l.n]), [[' ', 3, 3], ['-', 4, undefined], ['+', undefined, 4], ['+', undefined, 5], [' ', 5, 6]]);
  assert.strictEqual(f['B.kt'].removed, 2);
});
