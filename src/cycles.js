'use strict';

// Cycle check between two graph snapshots. Each strongly connected
// component of `b` with 2+ nodes is a cycle, reported once.

const byId = (x, y) => (x < y ? -1 : x > y ? 1 : 0);

function cycleViolations(a, b) {
  const all = Object.values(b.edges).sort((x, y) => byId(x.id, y.id));
  // Sorted neighbour lists make the BFS, and so the reported cycle,
  // depend only on the graph, not on insertion order.
  const adj = new Map(Object.keys(b.nodes).map((id) => [id, []]));
  for (const e of all) {
    if (!adj.has(e.from)) adj.set(e.from, []);
    if (!adj.has(e.to)) adj.set(e.to, []);
    adj.get(e.from).push(e.to);
  }
  for (const list of adj.values()) list.sort(byId);

  const comps = sccs(adj);
  const compOf = new Map();
  comps.forEach((nodes, c) => nodes.forEach((n) => compOf.set(n, c)));
  const internal = comps.map(() => []);
  for (const e of all) {
    const c = compOf.get(e.from);
    if (c !== undefined && c === compOf.get(e.to)) internal[c].push(e);
  }

  const out = comps.map((_, c) => {
    const edges = internal[c];
    // Prefer the first new edge: that is what the change introduced.
    const missing = edges.find((e) => a.edges[e.id] === undefined);
    const start = missing || edges[0];
    const nodes = shortestBack(adj, compOf, c, start); // to ... from
    const ids = [start.id];
    for (let i = 0; i + 1 < nodes.length; i++) {
      ids.push(`${nodes[i]}->${nodes[i + 1]}`);
    }
    return {
      edge: start.id,
      rule: 'cycle',
      why: [start.from, ...nodes].join(' → '),
      new: missing !== undefined,
      edges: ids,
    };
  });
  return out.sort((x, y) => byId(x.edge, y.edge));
}

// BFS from edge.to to edge.from, staying inside component c.
// Returns the nodes from edge.to to edge.from (both included).
function shortestBack(adj, compOf, c, edge) {
  const prev = new Map([[edge.to, null]]);
  const queue = [edge.to];
  for (let i = 0; i < queue.length && !prev.has(edge.from); i++) {
    for (const w of adj.get(queue[i])) {
      if (compOf.get(w) !== c || prev.has(w)) continue;
      prev.set(w, queue[i]);
      queue.push(w);
    }
  }
  const path = [];
  for (let v = edge.from; v !== null; v = prev.get(v)) path.push(v);
  return path.reverse();
}

// Iterative Tarjan: an explicit work stack instead of recursion, so a
// long ring cannot overflow the call stack. Returns components of 2+ nodes.
function sccs(adj) {
  let index = 0;
  const idx = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  for (const root of adj.keys()) {
    if (idx.has(root)) continue;
    const work = [[root, 0]]; // [node, next neighbour position]
    idx.set(root, index);
    low.set(root, index++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const frame = work[work.length - 1];
      const v = frame[0];
      const next = adj.get(v);
      if (frame[1] < next.length) {
        const w = next[frame[1]++];
        if (!idx.has(w)) {
          idx.set(w, index);
          low.set(w, index++);
          stack.push(w);
          onStack.add(w);
          work.push([w, 0]);
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v), idx.get(w)));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const p = work[work.length - 1][0];
        low.set(p, Math.min(low.get(p), low.get(v)));
      }
      if (low.get(v) === idx.get(v)) {
        const comp = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length >= 2) out.push(comp);
      }
    }
  }
  return out;
}

module.exports = { cycleViolations };
