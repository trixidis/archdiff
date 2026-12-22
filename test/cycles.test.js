'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { cycleViolations } = require('../src/cycles');

// Build a graph from 'a->b' strings; nodes are the edge endpoints.
function graph(...pairs) {
  const g = { nodes: {}, edges: {} };
  for (const p of pairs) {
    const [from, to] = p.split('->');
    g.nodes[from] = {};
    g.nodes[to] = {};
    const id = `${from}->${to}`;
    g.edges[id] = { id, from, to };
  }
  return g;
}

test('no cycle gives no violations', () => {
  const b = graph('a->b', 'b->c');
  assert.deepStrictEqual(cycleViolations(graph(), b), []);
});

test('two-node cycle', () => {
  const res = cycleViolations(graph('a->b'), graph('a->b', 'b->a'));
  assert.deepStrictEqual(res, [{
    edge: 'b->a',
    rule: 'cycle',
    why: 'b → a → b',
    new: true,
    edges: ['b->a', 'a->b'],
  }]);
});

test('three-node cycle', () => {
  const res = cycleViolations(graph(), graph('a->b', 'b->c', 'c->a'));
  assert.deepStrictEqual(res, [{
    edge: 'a->b',
    rule: 'cycle',
    why: 'a → b → c → a',
    new: true,
    edges: ['a->b', 'b->c', 'c->a'],
  }]);
});

test('pre-existing cycle is not new', () => {
  const g = graph('a->b', 'b->a');
  const res = cycleViolations(g, g);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].new, false);
  assert.strictEqual(res[0].edge, 'a->b');
});

test('new edge inside an existing component is the reported edge', () => {
  const a = graph('a->b', 'b->c', 'c->a');
  const b = graph('a->b', 'b->c', 'c->a', 'a->c');
  const res = cycleViolations(a, b);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].new, true);
  assert.strictEqual(res[0].edge, 'a->c');
  assert.deepStrictEqual(res[0].edges, ['a->c', 'c->a']);
});

test('two separate cycles give two violations sorted by edge', () => {
  const b = graph('x->y', 'y->x', 'a->b', 'b->a');
  const res = cycleViolations(graph(), b);
  assert.deepStrictEqual(res.map((v) => v.edge), ['a->b', 'x->y']);
});

test('shortest path is chosen when a shortcut exists', () => {
  // Long way b->c->d->a, and a direct shortcut b->a.
  const b = graph('a->b', 'b->c', 'c->d', 'd->a', 'b->a');
  const res = cycleViolations(graph(), b);
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].why, 'a → b → a');
  assert.deepStrictEqual(res[0].edges, ['a->b', 'b->a']);
});

test('insertion order does not change the result', () => {
  const pairs = ['a->b', 'b->c', 'c->a', 'c->d', 'd->e', 'e->d', 'b->a'];
  const forward = cycleViolations(graph(), graph(...pairs));
  const backward = cycleViolations(graph(), graph(...[...pairs].reverse()));
  assert.deepStrictEqual(backward, forward);
});

test('a 20000-node ring does not overflow the stack', () => {
  const n = 20000;
  const pairs = Array.from({ length: n }, (_, i) => `n${i}->n${(i + 1) % n}`);
  const res = cycleViolations(graph(), graph(...pairs));
  assert.strictEqual(res.length, 1);
  assert.strictEqual(res[0].edges.length, n);
  assert.strictEqual(res[0].new, true);
});
