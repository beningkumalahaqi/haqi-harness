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

// --- task-routing skill matrix (skills/main/task-routing) ---

test("small UI change -> karpathy", () => {
  const d = classifyTask("Small CSS adjustment: reduce padding on the sidebar and button color");
  assert.equal(d.agent, "karpathy");
  assert.equal(d.classification, "trivial");
  assert.equal(d.complexity, "low");
});

test("simple localized bug with obvious cause -> karpathy", () => {
  const d = classifyTask("Fix a simple localized bug with an obvious cause in the date formatter");
  assert.equal(d.agent, "karpathy");
});

test("normal backend feature -> matt", () => {
  const d = classifyTask("Implement a new backend feature for invoice generation");
  assert.equal(d.agent, "matt");
  assert.equal(d.classification, "normal");
});

test("API behavior change -> matt", () => {
  const d = classifyTask("Change API behavior: the endpoint should return 422 for invalid payloads");
  assert.equal(d.agent, "matt");
});

test("non-trivial regression bug -> matt", () => {
  const d = classifyTask("Fix a non-trivial regression bug in checkout totals calculation");
  assert.equal(d.agent, "matt");
});

test("large multi-component feature -> pstack", () => {
  const d = classifyTask("Large feature spanning frontend, backend, and infrastructure: add realtime collaboration");
  assert.equal(d.agent, "pstack");
  assert.equal(d.classification, "complex");
  assert.equal(d.complexity, "high");
});

test("complex architectural migration -> pstack", () => {
  const d = classifyTask("Complex architectural migration from REST to a new service mesh across multiple components");
  assert.equal(d.agent, "pstack");
});

test("explicit requests in task text win", () => {
  assert.equal(classifyTask("Use Matt for this: implement the billing endpoint").agent, "matt");
  assert.equal(classifyTask("Use Karpathy and keep it minimal: tweak the icon spacing").agent, "karpathy");
  assert.equal(classifyTask("Use Pstack to handle this end-to-end: migrate the platform").agent, "pstack");
  const d = classifyTask("Use Karpathy and keep it minimal: tweak the icon spacing");
  assert.equal(d.explicit, true);
  assert.ok(d.userConstraints.includes("explicit:karpathy"));
  assert.ok(d.userConstraints.includes("minimal"));
});

test("investigate-only / plan-only constraints are captured", () => {
  const d1 = classifyTask("Just investigate why the cache expires; don't implement anything");
  assert.ok(d1.userConstraints.includes("investigate-only"));
  const d2 = classifyTask("Plan this but don't code yet: backend feature for reporting");
  assert.ok(d2.userConstraints.includes("plan-only"));
});

test("insufficient information -> conservative matt + clarificationNeeded", () => {
  const d = classifyTask("Update the thing");
  assert.equal(d.agent, "matt");
  assert.equal(d.clarificationNeeded, true);
  assert.equal(d.selectedSpecialist, "matt");
});

test("high-risk task routes cautiously (never karpathy unless explicit)", () => {
  const d = classifyTask("Make a quick simple change to authentication token handling in production");
  assert.equal(d.risk, "high");
  assert.equal(d.agent, "matt");
  const explicit = classifyTask("Use Karpathy: simple quick change to authentication token handling in production");
  assert.equal(explicit.agent, "karpathy"); // explicit user choice respected
  assert.equal(explicit.risk, "high");
});

test("structured decision fields are populated", () => {
  const d = classifyTask("Implement backend API endpoint for invoices with regression tests");
  assert.equal(d.selectedSpecialist, d.agent);
  assert.ok(d.reason.length > 0);
  assert.ok(d.expectedWorkflow.length > 0);
  assert.ok(d.acceptanceCriteria.length > 0);
  assert.ok(Array.isArray(d.userConstraints));
  assert.ok(["trivial", "normal", "complex"].includes(d.classification));
});

test("main routes to exactly one specialist (never all three)", () => {
  for (const task of [
    "Fix a typo",
    "Implement backend API endpoint",
    "Large architecture migration across multiple components",
    "Update the thing",
    "Use Matt for this feature",
  ]) {
    const d = classifyTask(task);
    assert.ok(["karpathy", "matt", "pstack"].includes(d.agent));
    assert.equal(typeof d.agent, "string"); // single-valued, not a fan-out list
  }
});
