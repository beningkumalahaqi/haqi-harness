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

// --- audit fixes ---

test("negated explicit mention is ignored (Never use Pstack)", () => {
  const d = classifyTask("Never use Pstack: fix a typo in the README");
  assert.equal(d.agent, "karpathy");
  assert.equal(d.explicit, false);
  assert.ok(!d.userConstraints.includes("explicit:pstack"));

  const d2 = classifyTask("Do not use Matt: fix a typo in the README");
  assert.equal(d2.agent, "karpathy");
  assert.equal(d2.explicit, false);

  const d3 = classifyTask("Don't use Karpathy: implement a backend API endpoint");
  assert.equal(d3.agent, "matt");
  assert.equal(d3.explicit, false);
  assert.ok(!d3.userConstraints.includes("explicit:karpathy"));

  const d4 = classifyTask("Whether to use Pstack is unclear: fix a typo");
  assert.equal(d4.explicit, false);
  assert.notEqual(d4.agent, "pstack");
});

test("negated first mention does not block a later positive mention", () => {
  const d = classifyTask("Don't use Matt, use Karpathy: fix a typo");
  assert.equal(d.agent, "karpathy");
  assert.equal(d.explicit, true);
  assert.deepEqual(d.userConstraints.filter((c) => c.startsWith("explicit:")), ["explicit:karpathy"]);
});

test("explicit verbs: route to / assign / let ... handle / have ... handle / using", () => {
  const routed = classifyTask("Route to Pstack: large architecture migration across multiple components");
  assert.equal(routed.agent, "pstack");
  assert.equal(routed.explicit, true);

  const assigned = classifyTask("Assign this task to Matt: implement a backend API endpoint");
  assert.equal(assigned.agent, "matt");
  assert.equal(assigned.explicit, true);

  const letHandle = classifyTask("Let Karpathy handle this: fix a typo");
  assert.equal(letHandle.agent, "karpathy");
  assert.equal(letHandle.explicit, true);

  const haveHandle = classifyTask("Have Pstack handle this large migration");
  assert.equal(haveHandle.agent, "pstack");
  assert.equal(haveHandle.explicit, true);

  const using = classifyTask("Using Matt Pocock for this backend feature");
  assert.equal(using.agent, "matt");
  assert.equal(using.explicit, true);
});

test("flag --agent wins over text mention and emits exactly one explicit constraint", () => {
  const d = classifyTask("Use Pstack to handle this large migration", "karpathy");
  assert.equal(d.agent, "karpathy");
  assert.equal(d.explicit, true);
  assert.deepEqual(d.userConstraints.filter((c) => c.startsWith("explicit:")), ["explicit:karpathy"]);
});

test("stemming: gerunds and plurals still signal (rewriting / endpoints / migrating / test-driven)", () => {
  const rewriting = classifyTask("Rewriting entire backend");
  assert.equal(rewriting.agent, "pstack");
  assert.ok(rewriting.scores.pstack >= 3);

  const endpoints = classifyTask("Add endpoints for user profiles");
  assert.equal(endpoints.agent, "matt");
  assert.ok(endpoints.scores.matt >= 2);

  const migrating = classifyTask("Migrating the platform and redesigning services across multiple components");
  assert.equal(migrating.agent, "pstack");

  const tdd = classifyTask("Implementing new features test-driven with regression tests first");
  assert.equal(tdd.agent, "matt");
  assert.ok(tdd.scores.matt >= 3);
});

test("no karpathy veto: strictly-top karpathy wins despite pstack >= 3; ties go to matt", () => {
  const d = classifyTask("large button typo");
  assert.equal(d.agent, "karpathy");
  assert.ok(d.scores.pstack >= 3);
  assert.ok(d.scores.karpathy > d.scores.pstack);

  const tie = classifyTask("large typo");
  assert.equal(tie.agent, "matt");
  assert.equal(tie.ambiguous, true);
  assert.equal(tie.clarificationNeeded, true);
});

test("single weak signal (just) and long-task bonus alone never route away from matt", () => {
  const d = classifyTask("just update it");
  assert.equal(d.agent, "matt");
  assert.equal(d.clarificationNeeded, true);

  const longTask = "just update it and tell me what happens next please look at this over there ".repeat(10);
  assert.ok(longTask.length > 400);
  const d2 = classifyTask(longTask);
  assert.equal(d2.agent, "matt");
  assert.equal(d2.clarificationNeeded, true);
});

test("HIGH_RISK_RE: bounded auth and credential/data terms", () => {
  assert.equal(classifyTask("author biography").risk, "low");
  assert.equal(classifyTask("password reset for a user account").risk, "high");
  assert.equal(classifyTask("OAuth login flow").risk, "high");
  assert.equal(classifyTask("Drop users database").risk, "high");
  assert.equal(classifyTask("Delete the users table").risk, "high");
  assert.equal(classifyTask("Truncate dataset before reload").risk, "high");
});

test("classification/complexity/risk derive from signals, not the chosen agent", () => {
  const d = classifyTask("Fix a typo", "pstack");
  assert.equal(d.selectedSpecialist, "pstack");
  assert.equal(d.agent, "pstack");
  assert.equal(d.classification, "trivial");
  assert.equal(d.complexity, "low");
  assert.equal(d.risk, "low");

  const d2 = classifyTask("Large architecture migration across multiple components", "karpathy");
  assert.equal(d2.selectedSpecialist, "karpathy");
  assert.equal(d2.classification, "complex");
  assert.equal(d2.complexity, "high");
  assert.equal(d2.risk, "medium");

  const d3 = classifyTask("Implement backend API endpoint with regression tests");
  assert.equal(d3.classification, "normal");
  assert.equal(d3.complexity, "medium");
  assert.equal(d3.risk, "medium"); // matt score >= 3
});

test("plan-only / investigate-only allow intervening words and curly apostrophes", () => {
  assert.ok(classifyTask("Plan this, but don’t code yet: backend feature").userConstraints.includes("plan-only"));
  assert.ok(classifyTask("Plan but do not write code: API endpoint design").userConstraints.includes("plan-only"));
  assert.ok(classifyTask("Investigate the cache issue without implementing a fix").userConstraints.includes("investigate-only"));
  assert.ok(classifyTask("Investigate why totals are wrong; do not write code").userConstraints.includes("investigate-only"));
});

test("whitespace and unicode dashes are normalized before scoring", () => {
  const multiline = classifyTask("Add a new\nendpoint for invoices");
  assert.equal(multiline.agent, "matt");
  assert.ok(multiline.scores.matt >= 4); // add.*endpoint pattern matches across the newline

  const dash = classifyTask("Fix the bug with test—driven regression checks");
  assert.equal(dash.agent, "matt");
  assert.ok(dash.scores.matt >= 3);
});

test("rename is only a karpathy signal for label/text/button/file context", () => {
  const label = classifyTask("rename the submit button label");
  assert.equal(label.agent, "karpathy");

  const apiField = classifyTask("Rename userProfile API field");
  assert.equal(apiField.agent, "matt");
  assert.ok(apiField.scores.matt > apiField.scores.karpathy);
});
