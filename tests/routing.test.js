import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyTask } from "../dist/router.js";

test("small trivial fix routes to karpathy", () => {
  const d = classifyTask("Fix a typo in the README and adjust button color");
  assert.equal(d.agent, "karpathy");
});

test("normal backend feature routes to matt", () => {
  const d = classifyTask("Implement a backend API endpoint for user profiles with database storage");
  assert.equal(d.agent, "matt");
});

test("TDD regression bug routes to matt", () => {
  const d = classifyTask("Fix the bug in checkout totals and add a regression test-first");
  assert.equal(d.agent, "matt");
});

test("large architecture migration routes to pstack", () => {
  const d = classifyTask("Large multi-stage architecture migration across multiple components, autonomous end-to-end");
  assert.equal(d.agent, "pstack");
});

test("explicit agent always wins", () => {
  assert.equal(classifyTask("Fix a typo", "pstack").agent, "pstack");
  assert.equal(classifyTask("architecture migration", "karpathy").agent, "karpathy");
  assert.equal(classifyTask("Fix a typo", "pstack").explicit, true);
});

test("no-signal task defaults to matt (safe middle)", () => {
  assert.equal(classifyTask("Update the thing").agent, "matt");
});
