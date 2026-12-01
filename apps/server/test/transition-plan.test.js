import { test } from "node:test";
import assert from "node:assert/strict";
import { planTransition } from "../src/dj/transition-plan.js";

function analysis(bpm, duration = 180, confidence = 3) {
  const beats = [];
  for (let time = 0; time < duration; time += 60 / bpm) beats.push(time);
  return { bpm, beatSeconds: beats, beatConfidence: confidence, durationSeconds: duration };
}

test("aligns beat phase with a small tempo adjustment", () => {
  const plan = planTransition(analysis(128), analysis(125));
  assert.equal(plan.mode, "beatmatched");
  assert.ok(Math.abs(plan.speed - 128 / 125) < 1e-10);
  assert.ok(Math.abs(plan.outgoingStart + plan.incomingBeat / plan.speed - plan.outgoingBeat) < 1e-10);
  assert.ok(plan.outgoingStart + plan.duration <= 180);
});

test("uses a regular fade for incompatible or uncertain beats", () => {
  assert.equal(planTransition(analysis(128), analysis(90)).mode, "crossfade");
  assert.equal(planTransition(analysis(128, 180, 0), analysis(125)).mode, "crossfade");
  assert.equal(planTransition(analysis(128), { bpm: 125 }).mode, "crossfade");
  assert.equal(planTransition(analysis(128, 8), analysis(125)), null);
});

test("handles half-time tempo estimates without large speed changes", () => {
  const plan = planTransition(analysis(128), analysis(64));
  assert.equal(plan.mode, "beatmatched");
  assert.equal(plan.speed, 1);
});
