/**
 * lib/graph.js — tiny generic weighted-graph + Dijkstra. Pure, no I/O, no deps.
 * Used by lib/gtfs.js to find real shortest-time paths across the rail network
 * (nodes = GTFS stop_ids, edges = real inter-station ride times from stop_times.txt,
 * plus fixed-cost transfer edges between same-station-different-line stop_ids).
 */

class Graph {
  constructor() {
    this.adj = new Map(); // nodeId -> [{ to, weight, transfer }]
  }
  addNode(id) {
    if (!this.adj.has(id)) this.adj.set(id, []);
  }
  addEdge(a, b, weight, { directed = false, transfer = false } = {}) {
    this.addNode(a); this.addNode(b);
    this.adj.get(a).push({ to: b, weight, transfer });
    if (!directed) this.adj.get(b).push({ to: a, weight, transfer });
  }
  neighbors(id) { return this.adj.get(id) || []; }
  hasNode(id) { return this.adj.has(id); }
  get size() { return this.adj.size; }
}

// Multi-source Dijkstra. `sources` is an iterable of [nodeId, initialCost] pairs —
// lets a caller model "start from any of these node ids for free" (e.g. every
// platform/line variant of the same physical station). Returns { dist, prev } where
// `prev` maps nodeId -> { from, transfer } for path reconstruction (transfer-count etc).
//
// Graphs here are small (~a few hundred rail stations) so a plain array scan for
// pop-min is simpler than a binary heap and fast enough — not worth the complexity.
function dijkstra(graph, sources) {
  const dist = new Map();
  const prev = new Map();
  const visited = new Set();
  const pq = [];

  for (const [id, cost] of sources) {
    if (!graph.hasNode(id)) continue;
    if (!dist.has(id) || cost < dist.get(id)) {
      dist.set(id, cost);
      pq.push([id, cost]);
    }
  }

  while (pq.length) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) if (pq[i][1] < pq[bi][1]) bi = i;
    const [id, d] = pq.splice(bi, 1)[0];
    if (visited.has(id)) continue;
    if (d > dist.get(id)) continue;
    visited.add(id);
    for (const { to, weight, transfer } of graph.neighbors(id)) {
      const nd = d + weight;
      if (!dist.has(to) || nd < dist.get(to)) {
        dist.set(to, nd);
        prev.set(to, { from: id, transfer });
        pq.push([to, nd]);
      }
    }
  }
  return { dist, prev };
}

// Walk `prev` back from `targetId` to any source, counting transfer-edges used.
function countTransfers(prev, targetId) {
  let count = 0, cur = targetId;
  while (prev.has(cur)) {
    const step = prev.get(cur);
    if (step.transfer) count++;
    cur = step.from;
  }
  return count;
}

module.exports = { Graph, dijkstra, countTransfers };
