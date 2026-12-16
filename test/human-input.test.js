/**
 * Tests for the humanized-input math in lib/browse.js — pure logic, no browser.
 * bezierPoint must be a real quadratic bezier: endpoints exact at t=0/t=1,
 * midpoint honors the control point, and every point stays within the convex
 * hull of {from, cp, to} (a bezier can never leave it — if it does, the math
 * is wrong and the "human" path could fly off-page or through the target).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { bezierPoint } = require('../lib/browse');

test('bezierPoint: exact endpoints at t=0 and t=1', () => {
  const from = { x: 100, y: 120 }, cp = { x: 300, y: 500 }, to = { x: 600, y: 200 };
  assert.deepEqual(bezierPoint(0, from, cp, to), from);
  assert.deepEqual(bezierPoint(1, from, cp, to), to);
});

test('bezierPoint: t=0.5 is the quadratic-bezier midpoint (from + 2*cp + to)/4', () => {
  const from = { x: 0, y: 0 }, cp = { x: 0, y: 100 }, to = { x: 100, y: 0 };
  const mid = bezierPoint(0.5, from, cp, to);
  assert.equal(mid.x, 25); // (0 + 2*0 + 100)/4
  assert.equal(mid.y, 50); // (0 + 2*100 + 0)/4
});

test('bezierPoint: every sample stays inside the convex hull of {from, cp, to}', () => {
  const from = { x: 0, y: 0 }, cp = { x: 50, y: 500 }, to = { x: 400, y: 0 };
  for (let i = 0; i <= 20; i++) {
    const p = bezierPoint(i / 20, from, cp, to);
    assert.ok(p.x >= 0 && p.x <= 400, `x out of hull at t=${i / 20}: ${p.x}`);
    assert.ok(p.y >= 0 && p.y <= 500, `y out of hull at t=${i / 20}: ${p.y}`);
  }
});

test('bezierPoint: monotone-ish progress — consecutive samples never teleport backwards far', () => {
  const from = { x: 0, y: 0 }, cp = { x: 200, y: 300 }, to = { x: 800, y: 100 };
  let prev = 0;
  for (let i = 0; i <= 30; i++) {
    const p = bezierPoint(i / 30, from, cp, to);
    // x must advance (curve can't reverse x direction when cp.x is between endpoints)
    assert.ok(p.x >= prev - 0.001, `x reversed at t=${i / 30}`);
    prev = p.x;
  }
});
