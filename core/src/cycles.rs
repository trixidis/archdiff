//! Cycle check between two graph snapshots (port of src/cycles.js).
use crate::graph::{Graph, Violation};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet, VecDeque};

/// Each strongly connected component of `b` with 2+ nodes is a cycle, reported once.
pub fn cycle_violations(a: &Graph, b: &Graph) -> Vec<Violation> {
    let mut all: Vec<_> = b.edges.values().collect();
    all.sort_by(|x, y| x.id.cmp(&y.id));
    // Sorted neighbours make the reported cycle depend only on the graph.
    let mut adj: IndexMap<&str, Vec<&str>> = b.nodes.keys().map(|k| (k.as_str(), vec![])).collect();
    for e in &all {
        adj.entry(e.to.as_str()).or_default();
        adj.entry(e.from.as_str()).or_default().push(&e.to);
    }
    for list in adj.values_mut() { list.sort(); }
    let comps = sccs(&adj);
    let comp_of: HashMap<&str, usize> = comps.iter().enumerate().flat_map(|(c, ns)| ns.iter().map(move |n| (*n, c))).collect();

    let mut out: Vec<Violation> = (0..comps.len()).map(|c| {
        let edges: Vec<_> = all.iter().filter(|e| comp_of.get(e.from.as_str()) == Some(&c) && comp_of.get(e.to.as_str()) == Some(&c)).collect();
        // Prefer the first new edge: that is what the change introduced.
        let missing = edges.iter().find(|e| !a.edges.contains_key(&e.id));
        let start = missing.copied().unwrap_or(edges[0]);
        // BFS from start.to back to start.from, inside the component.
        let mut prev: HashMap<&str, &str> = HashMap::new();
        let mut seen: HashSet<&str> = HashSet::from([start.to.as_str()]);
        let mut queue = VecDeque::from([start.to.as_str()]);
        while let Some(v) = queue.pop_front() {
            if seen.contains(start.from.as_str()) { break; }
            for w in &adj[v] {
                if comp_of.get(w) == Some(&c) && seen.insert(w) { prev.insert(w, v); queue.push_back(w); }
            }
        }
        let mut path = vec![start.from.as_str()];
        while let Some(p) = prev.get(path.last().unwrap()) { path.push(p); }
        path.reverse(); // to ... from
        let mut ids = vec![start.id.clone()];
        ids.extend(path.windows(2).map(|w| format!("{}->{}", w[0], w[1])));
        let mut why = vec![start.from.as_str()];
        why.extend(&path);
        Violation { edge: start.id.clone(), rule: "cycle".into(), why: why.join(" → "), new: missing.is_some(), edges: Some(ids) }
    }).collect();
    out.sort_by(|x, y| x.edge.cmp(&y.edge));
    out
}

/// Iterative Tarjan. Components of 2+ nodes.
fn sccs<'a>(adj: &IndexMap<&'a str, Vec<&'a str>>) -> Vec<Vec<&'a str>> {
    let mut index = 0;
    let (mut idx, mut low) = (HashMap::new(), HashMap::new());
    let (mut on_stack, mut stack, mut out) = (HashSet::new(), Vec::new(), Vec::new());
    for root in adj.keys().copied() {
        if idx.contains_key(root) { continue; }
        let mut work = vec![(root, 0usize)];
        idx.insert(root, index); low.insert(root, index); index += 1; stack.push(root); on_stack.insert(root);
        while let Some(&(v, pos)) = work.last() {
            if let Some(&w) = adj[v].get(pos) {
                work.last_mut().unwrap().1 += 1;
                if !idx.contains_key(w) {
                    idx.insert(w, index); low.insert(w, index); index += 1; stack.push(w); on_stack.insert(w); work.push((w, 0));
                } else if on_stack.contains(w) { let m = low[v].min(idx[w]); low.insert(v, m); }
                continue;
            }
            work.pop();
            if let Some(&(p, _)) = work.last() { let m = low[p].min(low[v]); low.insert(p, m); }
            if low[v] == idx[v] {
                let mut comp = vec![];
                loop { let w: &str = stack.pop().unwrap(); on_stack.remove(w); comp.push(w); if w == v { break; } }
                if comp.len() >= 2 { out.push(comp); }
            }
        }
    }
    out
}
