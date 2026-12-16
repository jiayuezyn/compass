/**
 * Pure-logic tests for lib/graph.js — generic weighted-graph Dijkstra. No network calls.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Graph, dijkstra, countTransfers } = require('../lib/graph');

test('dijkstra: finds the shorter of two paths between two nodes', () => {
  const g = new Graph();
  g.addEdge('A', 'B', 10, { directed: true });
  g.addEdge('A', 'C', 1, { directed: true });
  g.addEdge('C', 'B', 1, { directed: true });
  const { dist } = dijkstra(g, [['A', 0]]);
  assert.equal(dist.get('B'), 2); // via C, not the direct 10-weight edge
});

test('dijkstra: multi-source picks whichever source reaches a node fastest', () => {
  const g = new Graph();
  g.addEdge('A', 'X', 5, { directed: true });
  g.addEdge('B', 'X', 1, { directed: true });
  const { dist } = dijkstra(g, [['A', 0], ['B', 0]]);
  assert.equal(dist.get('X'), 1);
});

test('dijkstra: initial source cost is honored (e.g. a walk-time head start)', () => {
  const g = new Graph();
  g.addEdge('A', 'B', 1, { directed: true });
  const { dist } = dijkstra(g, [['A', 100]]);
  assert.equal(dist.get('B'), 101);
});

test('dijkstra: unreachable node is absent from dist', () => {
  const g = new Graph();
  g.addNode('A'); g.addNode('B');
  const { dist } = dijkstra(g, [['A', 0]]);
  assert.equal(dist.has('B'), false);
});

test('countTransfers: counts only edges flagged transfer along the shortest path', () => {
  const g = new Graph();
  g.addEdge('A', 'B', 1, { directed: true }); // ride
  g.addEdge('B', 'C', 5, { transfer: true }); // transfer
  g.addEdge('C', 'D', 1, { directed: true }); // ride
  const { prev } = dijkstra(g, [['A', 0]]);
  assert.equal(countTransfers(prev, 'D'), 1);
  assert.equal(countTransfers(prev, 'B'), 0);
});

test('Graph: undirected edge (default) is traversable both ways', () => {
  const g = new Graph();
  g.addEdge('A', 'B', 3);
  const fwd = dijkstra(g, [['A', 0]]).dist;
  const back = dijkstra(g, [['B', 0]]).dist;
  assert.equal(fwd.get('B'), 3);
  assert.equal(back.get('A'), 3);
});

test('Graph: directed edge only traversable one way', () => {
  const g = new Graph();
  g.addEdge('A', 'B', 3, { directed: true });
  const fwd = dijkstra(g, [['A', 0]]).dist;
  const back = dijkstra(g, [['B', 0]]).dist;
  assert.equal(fwd.get('B'), 3);
  assert.equal(back.has('A'), false);
});
