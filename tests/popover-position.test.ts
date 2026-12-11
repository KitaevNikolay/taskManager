import test from 'node:test';
import assert from 'node:assert/strict';
import { computePopoverPlacement } from '../client/src/components/popoverPosition.ts';

test('aligns left when dropdown fits within right viewport edge', () => {
  const p = computePopoverPlacement({
    triggerRect: { left: 200, right: 410, top: 60, bottom: 92 },
    popWidth: 340,
    popHeight: 300,
    viewportWidth: 1400,
    viewportHeight: 900,
  });
  assert.equal(p.left, 0);
  assert.equal(p.up, false);
});

test('aligns right edge with trigger when dropdown would overflow right side of viewport', () => {
  const p = computePopoverPlacement({
    triggerRect: { left: 1150, right: 1360, top: 60, bottom: 92 },
    popWidth: 360,
    popHeight: 300,
    viewportWidth: 1380,
    viewportHeight: 900,
  });
  // trigger.right (1360) - popWidth (360) = 1000; 1000 - trigger.left (1150) = -150
  assert.equal(p.left, -150);
  assert.equal(p.up, false);
  // Resulting viewport right edge = 1150 - 150 + 360 = 1360 <= 1368 (no horizontal overflow!)
  assert.ok(1150 + p.left + 360 <= 1380 - 12);
});

test('clamps inside viewport margins on narrow screens even if trigger is near edge', () => {
  const p = computePopoverPlacement({
    triggerRect: { left: 180, right: 350, top: 60, bottom: 92 },
    popWidth: 360,
    popHeight: 300,
    viewportWidth: 360,
    viewportHeight: 700,
  });
  // Clamped to margin=12 -> viewportLeft=12 -> relative left = 12 - 180 = -168
  assert.equal(p.left, -168);
});

test('flips upward when near bottom of viewport and more space exists above', () => {
  const p = computePopoverPlacement({
    triggerRect: { left: 100, right: 310, top: 760, bottom: 792 },
    popWidth: 300,
    popHeight: 320,
    viewportWidth: 1280,
    viewportHeight: 820,
  });
  assert.equal(p.up, true);
});
