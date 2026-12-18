'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseKotlin } = require('../src/kotlin');

const SRC = `package a.b

/** { not a brace } */
class Vm @Inject constructor(
    private val repo: Repo, // )
    val name: String = "x { y",
) : Base(), Api<Int> {
    private val _s = MutableStateFlow(0)
    var count: Int = 0
        private set

    init { load() }

    fun onClick(id: Long, label: String = "") {
        val local = 1
        fun nested() {}
    }

    suspend fun <T> load(
        page: Int,
    ): List<T> = emptyList()

    private fun String.clean() = trim()

    companion object { const val MAX = 3 }
}

@Composable
fun Screen(vm: Vm, modifier: Modifier = Modifier) {
    Text("$\{vm.name} }")
}
`;

test('reads classes, constructor properties, members and top-level functions', () => {
  const r = parseKotlin(SRC, 'Vm.kt');
  const byName = Object.fromEntries(r.map(c => [c.name, c]));
  assert.deepStrictEqual(Object.keys(byName).sort(), ['Vm', 'Vm.Companion', 'Vm.kt']);
  const vm = byName.Vm;
  assert.strictEqual(vm.signature, 'class Vm(private val repo: Repo, val name: String) : Base(), Api<Int>');
  assert.deepStrictEqual(vm.members.map(m => m.signature), [
    'private val repo: Repo',
    'val name: String',
    'private val _s',
    'var count: Int',
    'init { … }',
    'fun onClick(id: Long, label: String): Unit',
    'suspend fun <T> load(page: Int): List<T>',
    'private fun String.clean(): (inféré)',
  ]);
  assert.match(vm.members.find(m => m.name === 'onClick').text, /fun nested/);
  assert.deepStrictEqual(byName['Vm.kt'].members.map(m => m.name), ['Screen']);
  assert.deepStrictEqual(byName['Vm.Companion'].members.map(m => m.name), ['MAX']);
});
