import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolation (like workflow.test.js): HAQI_HOME must be set before any dist
// import is evaluated, so PATHS/state/logs/.pi-agent resolve to a temp dir.
const haqiHome = mkdtempSync(join(tmpdir(), "haqi-routing-home-"));
process.env.HAQI_HOME = haqiHome;
after(() => rmSync(haqiHome, { recursive: true, force: true }));

const { classifyTask } = await import("../dist/router.js");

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

// One isolated test per high-risk keyword class: each task is otherwise
// strictly karpathy-shaped, so only the risk escalation can route it to matt.
for (const keyword of ["payment", "security", "login", "secret", "token"]) {
  test(`high-risk keyword "${keyword}" escalates a karpathy-shaped task to matt`, () => {
    const d = classifyTask(`Fix a typo in the ${keyword} label`);
    assert.equal(d.risk, "high");
    assert.ok(d.scores.karpathy > d.scores.matt && d.scores.karpathy > d.scores.pstack, "task must be karpathy-shaped before escalation");
    assert.equal(d.classification, "trivial");
    assert.equal(d.explicit, false);
    assert.equal(d.agent, "matt");
  });
}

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
    assert.equal(Array.isArray(d.agent), false, "agent must be a single specialist id, not a fan-out list");
    assert.ok(["karpathy", "matt", "pstack"].includes(d.agent));
    assert.equal(d.agent, d.selectedSpecialist);
    assert.deepEqual(Object.keys(d.scores).sort(), ["karpathy", "matt", "pstack"]);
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
  assert.deepEqual(tie.scores, { karpathy: 3, matt: 0, pstack: 3 });
  assert.equal(tie.agent, "matt");
  assert.equal(tie.ambiguous, true);
  assert.equal(tie.clarificationNeeded, true);
  // Strict-> classification: a karpathy==pstack tie is neither trivial nor complex.
  assert.equal(tie.classification, "normal");
  assert.equal(tie.complexity, "medium");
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
  // Length bonus is not applied when pstack has no signal score (audit fix 6);
  // baseTotal is insufficient, so the conservative matt default stands.
  assert.equal(d2.scores.pstack, 0);
  assert.equal(d2.classification, "normal");
});

test("length bonus is the decisive tie-breaker when a pstack signal already exists", () => {
  // Base scores tie karpathy==pstack==3 ("typo" vs "large"); neutral padding
  // pushes length >400, so the +1 length bonus must break the tie toward
  // pstack. Deleting the bonus would fall back to the matt tie default.
  const pad = " lorem ipsum dolor sit amet consectetur adipiscing elit".repeat(10);
  const task = "large typo" + pad;
  assert.ok(task.length > 400);
  const d = classifyTask(task);
  assert.deepEqual(d.scores, { karpathy: 3, matt: 0, pstack: 4 });
  assert.equal(d.scores.pstack, d.scores.karpathy + 1);
  assert.equal(d.agent, "pstack");
  assert.equal(d.ambiguous, false);
  assert.equal(d.clarificationNeeded, false);
  assert.equal(d.classification, "complex");
  assert.equal(d.complexity, "high");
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

// --- adversarial audit round 2 fixes ---

test("fix 1: avoid/refrain-from negate explicit; long-range clause negation; idioms do not negate", () => {
  const avoid = classifyTask("avoid using pstack, fix typo");
  assert.equal(avoid.agent, "karpathy");
  assert.equal(avoid.explicit, false);

  const refrain = classifyTask("refrain from using pstack, fix typo");
  assert.equal(refrain.agent, "karpathy");
  assert.equal(refrain.explicit, false);

  const longNeg = classifyTask("do not under any circumstances whatsoever use pstack to fix typo");
  assert.equal(longNeg.explicit, false);
  assert.notEqual(longNeg.agent, "pstack");
  assert.equal(classifyTask("do not under any circumstances whatsoever use pstack, fix typo").agent, "karpathy");

  assert.equal(classifyTask("never mind, use pstack to fix typo").agent, "pstack");
  assert.equal(classifyTask("never mind use pstack to fix typo").explicit, true);
  assert.equal(classifyTask("without doubt, use pstack to fix typo").agent, "pstack");
  const notOnly = classifyTask("not only use pstack to fix typo");
  assert.equal(notOnly.agent, "pstack");
  assert.equal(notOnly.explicit, true);
});

test("fix 2: quoted specialist mentions are not explicit", () => {
  for (const task of [
    "'use pstack' is quoted in the ticket; fix typo",
    '"use pstack" is quoted in the ticket; fix typo',
    "`use pstack` is quoted in the ticket; fix typo",
  ]) {
    const d = classifyTask(task);
    assert.equal(d.agent, "karpathy", task);
    assert.equal(d.explicit, false, task);
  }
});

test("fix 3: negated signals in a clause do not score", () => {
  const d1 = classifyTask("no need for comprehensive redesign, fix typo");
  assert.equal(d1.agent, "karpathy");
  assert.equal(d1.classification, "trivial");
  assert.equal(d1.scores.pstack, 0);

  const d2 = classifyTask("fix typo, not the entire comprehensive redesign");
  assert.equal(d2.agent, "karpathy");
  assert.equal(d2.scores.pstack, 0);

  // Positive control: same signals without negation still route to pstack.
  assert.equal(classifyTask("comprehensive redesign of entire system").agent, "pstack");
});

test("fix 4: bounded stems reject colorado/iconic/minority/bigot/largely/redesignate", () => {
  assert.equal(classifyTask("implement backend API for colorado travel database").agent, "matt");
  assert.equal(classifyTask("implement iconic feature").agent, "matt");
  assert.equal(classifyTask("fix minority representation bug in API endpoint").agent, "matt");
  assert.equal(classifyTask("remove the bigot insult, fix typo").agent, "karpathy");
  assert.equal(classifyTask("largely a typo fix").agent, "karpathy");
  assert.equal(classifyTask("redesignate the label, fix typo").agent, "karpathy");

  // Positive controls: bounded forms still signal.
  assert.equal(classifyTask("fix icon color").agent, "karpathy");
  assert.equal(classifyTask("minor typo fix").agent, "karpathy");
  assert.equal(classifyTask("big migration").agent, "pstack");
  assert.equal(classifyTask("redesigning services and migrating the platform").agent, "pstack");
});

test("fix 5: zero-width chars stripped, homoglyphs mapped, underscores split", () => {
  assert.equal(classifyTask("fix t\u200Bypo").agent, "karpathy");
  assert.equal(classifyTask("fix t\u200Cypo").agent, "karpathy");
  assert.equal(classifyTask("fix_typo_in_readme").agent, "karpathy");

  const homoglyph = classifyTask("use pst\u0430ck to fix typo");
  assert.equal(homoglyph.agent, "pstack");
  assert.equal(homoglyph.explicit, true);
  assert.equal(classifyTask("fix typ\u043E").agent, "karpathy");
});

test("fix 6: length bonus requires existing pstack signal (never flips alone)", () => {
  const longTypo = "fix typo " + "neutral word ".repeat(40);
  assert.ok(longTypo.length > 400);
  const d = classifyTask(longTypo);
  assert.equal(d.agent, "karpathy");
  assert.equal(d.scores.pstack, 0);
});

test("fix 7: explicit mention alone needs no clarification", () => {
  const d = classifyTask("use pstack");
  assert.equal(d.agent, "pstack");
  assert.equal(d.explicit, true);
  assert.equal(d.clarificationNeeded, false);
  assert.equal(classifyTask("", "pstack").clarificationNeeded, false);
});

test("fix 8: possessive 'using <specialist>'s' is not explicit (other forms unaffected)", () => {
  const d = classifyTask("using karpathy's approach, redesign the entire comprehensive system");
  assert.equal(d.agent, "pstack");
  assert.equal(d.explicit, false);

  assert.equal(classifyTask("using karpathy to fix typo").agent, "karpathy");
  assert.equal(classifyTask("using karpathy to fix typo").explicit, true);
  assert.equal(classifyTask("use karpathy's approach to fix typo").explicit, true);
});

// --- adversarial audit round 3 fixes ---

test("round3 fix1: perf is linear on negated-signal and unclosed-quote floods", () => {
  const negated = "don't " + "typo ".repeat(32000); // ~156KB, every hit negated
  const t0 = Date.now();
  classifyTask(negated);
  assert.ok(Date.now() - t0 < 5000, `negated flood took ${Date.now() - t0}ms`);

  const unclosed = "'a ".repeat(32000) + " typo"; // ~94KB of unclosed quotes
  const t1 = Date.now();
  classifyTask(unclosed);
  assert.ok(Date.now() - t1 < 5000, `unclosed-quote flood took ${Date.now() - t1}ms`);
});

test("round3 fix2: signal negation is a bounded window; explicit negation stays clause-wide", () => {
  const d = classifyTask("don't use pstack to fix typo");
  assert.equal(d.agent, "karpathy");
  assert.deepEqual(d.scores, { karpathy: 3, matt: 0, pstack: 0 });
  assert.equal(d.explicit, false);

  // Long-range negation still kills the explicit mention, but the typo after "to fix" scores.
  const longNeg = classifyTask("do not under any circumstances whatsoever use pstack to fix typo");
  assert.equal(longNeg.explicit, false);
  assert.equal(longNeg.agent, "karpathy");

  // but / then / em-dash are clause boundaries for signal suppression.
  assert.equal(classifyTask("never use pstack but fix typo").agent, "karpathy");
  assert.equal(classifyTask("don't use pstack then fix typo").agent, "karpathy");
  assert.equal(classifyTask("don't redesign \u2014 fix typo").agent, "karpathy");
  assert.equal(classifyTask("don't redesign \u2014 fix typo").scores.pstack, 0);

  // Negation within the window still suppresses: "no(0) need1 for2 comprehensive3 redesign4".
  const near = classifyTask("no need for comprehensive redesign, fix typo");
  assert.equal(near.scores.pstack, 0);
  assert.equal(near.agent, "karpathy");
});

test("round3 fix3: idiom split — never mind forgives mentions, suppresses signals; no doubt forgives signals", () => {
  const mind = classifyTask("never mind redesign whole system, fix typo");
  assert.equal(mind.agent, "karpathy");
  assert.deepEqual(mind.scores, { karpathy: 3, matt: 0, pstack: 0 });

  assert.equal(classifyTask("never mind, use pstack to fix typo").explicit, true);
  assert.equal(classifyTask("never mind use pstack to fix typo").explicit, true);
  assert.equal(classifyTask("never mind use pstack to fix typo").agent, "pstack");

  const noDoubt = classifyTask("no doubt redesign the whole system");
  assert.equal(noDoubt.agent, "pstack");
  assert.equal(noDoubt.scores.pstack, 5);
  assert.equal(classifyTask("without doubt redesign the whole system").agent, "pstack");
});

test("round3 fix4: signals score on quote-stripped text; lone backticked name after a verb counts", () => {
  const quoted = classifyTask("'don't use pstack' fix typo");
  assert.equal(quoted.agent, "karpathy");
  assert.equal(quoted.scores.karpathy, 3);
  assert.equal(quoted.explicit, false);
  assert.equal(classifyTask('"don\'t use pstack" fix typo').agent, "karpathy");

  const backticked = classifyTask("use `matt` fix typo");
  assert.equal(backticked.agent, "matt");
  assert.equal(backticked.explicit, true);
  assert.equal(classifyTask("using `pstack` to fix typo").explicit, true);

  // Whole quoted phrases still never count.
  const phrase = classifyTask("`use pstack` is quoted in the ticket; fix typo");
  assert.equal(phrase.explicit, false);
  assert.equal(phrase.agent, "karpathy");
});

test("round3 fix5: NFKC/NFKD folding and extended homoglyphs", () => {
  assert.equal(classifyTask("use \u03C0stack to fix typo").explicit, true); // π -> p
  assert.equal(classifyTask("use \u03C0stack to fix typo").agent, "pstack");
  assert.equal(classifyTask("use P\u0405TACK to fix typo").explicit, true); // Ѕ -> S
  assert.equal(classifyTask("use p\u03C3tack to fix typo").explicit, true); // σ -> s
  assert.equal(classifyTask("use m\u00E1tt to redesign whole system").agent, "matt"); // á -> a
  assert.equal(classifyTask("use ma\u0301tt to fix typo").explicit, true); // decomposed á
  assert.equal(classifyTask("use \uFF4D\uFF41\uFF54\uFF54 to fix typo").explicit, true); // fullwidth matt
  assert.equal(classifyTask("fix \uFF54\uFF59\uFF50\uFF4F").agent, "karpathy"); // fullwidth typo
  assert.ok(classifyTask("add e\u03B7dpoint for profiles").scores.matt >= 2); // η -> n ... endpoint
});

test("round3 fix6: derived stems signal without reopening bounded-stem false positives", () => {
  for (const task of ["fix the wordings", "fix the paddings", "fix the spacings", "fix the colorings", "fix the colourings"]) {
    assert.equal(classifyTask(task).agent, "karpathy", task);
  }
  assert.equal(classifyTask("perform extractions in the backend").scores.matt, 3);
  assert.equal(classifyTask("add routings").scores.matt, 2);
  assert.equal(classifyTask("add routings").clarificationNeeded, false);
  assert.equal(classifyTask("do refactorings in the backend").scores.matt, 3);

  // Exclusions from round 2 still hold.
  assert.equal(classifyTask("implement backend API for colorado travel database").scores.karpathy, 0);
  assert.equal(classifyTask("largely a typo fix").agent, "karpathy");
  assert.equal(classifyTask("redesignate the label, fix typo").agent, "karpathy");
});

test("round3 fix7: version/domain dots are not clause breaks; domain names are not explicit mentions", () => {
  const version = classifyTask("don't fix the v1.2 typo");
  assert.equal(version.scores.karpathy, 0);
  assert.equal(version.agent, "matt");
  assert.equal(version.clarificationNeeded, true);

  assert.equal(classifyTask("use pstack.io to fix typo").explicit, false);
  assert.equal(classifyTask("use pstack.io to fix typo").agent, "karpathy");
  assert.equal(classifyTask("use matt.example.com to fix typo").explicit, false);

  const sentence = classifyTask("api v1.2 endpoint. use matt to fix typo");
  assert.equal(sentence.explicit, true);
  assert.equal(sentence.agent, "matt");
});

// --- adversarial audit round 4 fixes ---

test("round4 fix1: frontend/backend/infra span check is linear (no ReDoS) and order-independent", () => {
  const t0 = Date.now();
  const d = classifyTask("frontend backend ".repeat(1500)); // ~25.5k chars, no infra anchor
  assert.ok(Date.now() - t0 < 1000, `frontend/backend flood took ${Date.now() - t0}ms`);

  const mixed = ("lorem ipsum frontend backend dolor sit amet consectetur adipiscing elit ").repeat(800).slice(0, 50000);
  const t1 = Date.now();
  classifyTask(mixed);
  assert.ok(Date.now() - t1 < 1000, `50k mixed filler took ${Date.now() - t1}ms`);

  // All three anchors within a 200-char window, any order, still signal pstack.
  const spans = classifyTask("large infrastructure backend frontend platform overhaul");
  assert.equal(spans.agent, "pstack");
  assert.ok(spans.scores.pstack >= 5); // large(3) + spans-multiple-subsystems(2)

  // Bounded crossing: add...endpoint only counts within 120 chars.
  const far = classifyTask("add " + "filler ".repeat(40) + "endpoint for profiles");
  assert.equal(far.scores.matt, 2); // endpoint row only; bounded add.* row does not reach
  assert.ok(classifyTask("add endpoint for profiles").scores.matt >= 4);
});

test("round4 fix2: explicit + high-risk scan full text past cap; truncated reported", () => {
  const filler = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(1100).slice(0, 50100);
  assert.ok(filler.length > 50000);

  const d = classifyTask(filler + " use karpathy fix typo");
  assert.equal(d.agent, "karpathy");
  assert.equal(d.explicit, true);
  assert.equal(d.truncated, true);
  assert.equal(d.clarificationNeeded, false); // explicit found in full scan

  const risky = classifyTask(filler + " payment auth login");
  assert.equal(risky.risk, "high");
  assert.equal(risky.truncated, true);

  // Truncated without explicit: decisive capped signal still routes, but clarification is flagged.
  const capped = classifyTask("fix typo " + filler);
  assert.equal(capped.agent, "karpathy");
  assert.equal(capped.truncated, true);
  assert.equal(capped.clarificationNeeded, true);

  assert.equal(classifyTask("fix typo").truncated, false);
});

test("round4 fix3: suppressed hit chains to adjacent signal tokens in same segment", () => {
  const d = classifyTask("no need for any of the comprehensive redesign plans");
  assert.equal(d.scores.pstack, 0); // comprehensive suppressed (dist 6), redesign chained (dist +1)

  const withTypo = classifyTask("no need for any of the comprehensive redesign plans, just fix typo");
  assert.equal(withTypo.agent, "karpathy");
  assert.equal(withTypo.scores.pstack, 0);

  // Positive control unchanged.
  assert.equal(classifyTask("comprehensive redesign of entire system").agent, "pstack");
});

test("round4 fix4: purpose-to resets; specialist+to asymmetric first-token suppression", () => {
  // Auditor case: redesign (first token after specialist+to) suppressed, later typo clause scores.
  const rejected = classifyTask("don't use pstack to redesign whole system, fix typo");
  assert.equal(rejected.agent, "karpathy");
  assert.equal(rejected.scores.pstack, 0);
  assert.equal(rejected.explicit, false);

  // Round-3 case preserved: typo is not the first token after specialist+to -> scores.
  const purpose = classifyTask("don't use pstack to fix typo");
  assert.equal(purpose.agent, "karpathy");
  assert.deepEqual(purpose.scores, { karpathy: 3, matt: 0, pstack: 0 });

  // Purpose infinitive after a negated verb: redesign suppressed, typo scores.
  const verbPurpose = classifyTask("don't redesign to fix typo");
  assert.equal(verbPurpose.agent, "karpathy");
  assert.equal(verbPurpose.scores.pstack, 0);
  assert.ok(verbPurpose.scores.karpathy >= 3);
});

test("round4 fix5: 'no' negates explicit mentions, with 'no doubt' guard", () => {
  const noNeed = classifyTask("no need to use pstack to redesign whole system, fix typo");
  assert.equal(noNeed.explicit, false);
  assert.equal(noNeed.agent, "karpathy");

  assert.equal(classifyTask("no doubt use pstack to fix typo").explicit, true);
  assert.equal(classifyTask("no doubt use pstack to fix typo").agent, "pstack");
  // Comma-segmented discourse "no" still does not block a later explicit mention.
  assert.equal(classifyTask("no, use karpathy to fix typo").explicit, true);
});

test("round4 fix6: apostrophe variants fold in negation (U+02BC, U+00B4, backtick)", () => {
  for (const task of [
    "don\u02BCt redesign whole system, fix typo",
    "don\u00B4t redesign whole system, fix typo",
    "don't redesign whole system, fix typo",
  ]) {
    const d = classifyTask(task);
    assert.equal(d.agent, "karpathy", task);
    assert.equal(d.scores.pstack, 0, task);
  }
  const backticked = classifyTask("don`t redesign whole system, fix typo");
  assert.equal(backticked.agent, "karpathy");
  assert.equal(backticked.scores.pstack, 0);
});

test("round4 fix7: hyphen/underscore-joined then is not a segment break", () => {
  const hyphen = classifyTask("don't then-fix typo redesign whole system");
  assert.deepEqual(hyphen.scores, { karpathy: 0, matt: 0, pstack: 0 });

  const underscore = classifyTask("don't then_fix typo redesign whole system");
  assert.deepEqual(underscore.scores, { karpathy: 0, matt: 0, pstack: 0 });

  // Standalone then still breaks: redesign after it scores.
  const standalone = classifyTask("don't fix typo then redesign whole system");
  assert.ok(standalone.scores.pstack >= 3);
  assert.equal(standalone.agent, "pstack");

  // Underscore-joined signal words still score via the space-substituted copy.
  assert.equal(classifyTask("fix_typo_in_readme").agent, "karpathy");
});

// --- adversarial audit round 5 fixes ---

test("round5 fix1: infra anchor is token-boundaried (infrared / fused token do not count)", () => {
  const infrared = classifyTask("infrared frontend backend");
  assert.equal(infrared.scores.pstack, 0); // backend (matt) alone
  assert.equal(infrared.scores.matt, 2);
  assert.equal(infrared.ambiguous, false);
  assert.equal(infrared.clarificationNeeded, false);

  // The FP span previously flipped this to pstack; now large(3)==typo(3) -> matt tie.
  const flipped = classifyTask("large infrared frontend backend typo");
  assert.equal(flipped.scores.pstack, 3);
  assert.equal(flipped.agent, "matt");
  assert.equal(flipped.ambiguous, true);

  // Genuine infrastructure still anchors the span.
  assert.equal(classifyTask("infrastructure frontend backend").scores.pstack, 2);
  assert.equal(classifyTask("large infrastructure frontend backend typo").agent, "pstack");

  // Fused token: substring anchors inside one word do not count.
  assert.equal(classifyTask("frontendbackendinfra").scores.pstack, 0);
});

test("round5 fix2: span is suppressed when any constituting anchor is negated", () => {
  const middle = classifyTask("frontend don't use backend infra");
  assert.equal(middle.agent, "matt");
  assert.equal(middle.scores.pstack, 0);
  assert.equal(middle.clarificationNeeded, true);

  const last = classifyTask("frontend backend, don't touch infra");
  assert.equal(last.agent, "matt");
  assert.equal(last.scores.pstack, 0);
  assert.equal(last.scores.matt, 2); // backend before the negation still scores
  assert.equal(last.clarificationNeeded, false);

  // Positive control: no negation anywhere in the window -> span scores.
  assert.ok(classifyTask("frontend backend infra").scores.pstack >= 2);
});

test("round5 fix3: chain suppression cannot ping-pong past the originating negation horizon", () => {
  // Auditor case: typo sits beyond the chain anchored at the directly-suppressed hits.
  const d = classifyTask("don't redesign migrate or rewrite the whole thing fix the bug typo");
  assert.equal(d.agent, "karpathy");
  assert.ok(d.scores.karpathy >= 3);
  assert.equal(d.scores.pstack, 0);

  // Spaced signal words every <=3 tokens must not re-arm the chain indefinitely.
  const spaced = classifyTask("don't redesign aa comprehensive bb architecture cc migration dd typo");
  assert.equal(spaced.agent, "karpathy");
  assert.equal(spaced.scores.pstack, 0);

  // One-hop chain still works (round-4 behavior preserved).
  assert.equal(classifyTask("no need for any of the comprehensive redesign plans").scores.pstack, 0);
});

test("round5 fix4: specialist+to first-token rule applies only to single-token matches", () => {
  // Multi-token purpose match starting at the first token after `to` now scores,
  // exactly like the `quickly` variant.
  const direct = classifyTask("don't use karpathy to fix the bug");
  assert.equal(direct.agent, "matt");
  assert.deepEqual(direct.scores, { karpathy: 0, matt: 2, pstack: 0 });
  assert.equal(direct.clarificationNeeded, false);
  assert.equal(direct.explicit, false);

  const quickly = classifyTask("don't use karpathy to quickly fix the bug");
  assert.deepEqual(quickly.scores, direct.scores);

  const addEndpoint = classifyTask("don't use pstack to add endpoint service");
  assert.ok(addEndpoint.scores.matt >= 2);

  // Single-token first-after-to match is still suppressed.
  const redesign = classifyTask("don't use matt to redesign");
  assert.equal(redesign.scores.pstack, 0);
  assert.equal(redesign.clarificationNeeded, true);

  // Typo (token after `fix`) still scores.
  const typo = classifyTask("don't use matt to fix typo");
  assert.equal(typo.agent, "karpathy");
  assert.deepEqual(typo.scores, { karpathy: 3, matt: 0, pstack: 0 });
});

test("round5 fix5: scored slice extends to the end of a token straddling the cap", () => {
  const straddling = "x".repeat(49997) + " typo"; // typo starts at 49998, ends past the cap
  assert.ok(straddling.length > 50000);
  const d = classifyTask(straddling);
  assert.equal(d.truncated, true);
  assert.equal(d.agent, "karpathy");
  assert.equal(d.scores.karpathy, 3);

  // Ends exactly at the cap: not truncated, still scores.
  const exact = classifyTask("x".repeat(49995) + " typo");
  assert.equal(exact.truncated, false);
  assert.equal(exact.agent, "karpathy");
});

test("round5 fix6: cap is measured post-normalization (NFKC expansion counts)", () => {
  // 26009 raw chars (ﬀ ligatures) expand to >50k normalized chars -> truncated.
  const d = classifyTask("\uFB00".repeat(26000) + " typo fix");
  assert.equal(d.truncated, true);
  // Whitespace collapse can pull a raw >cap task under the cap.
  assert.equal(classifyTask("typo" + " ".repeat(60000) + "fix").truncated, false);
});

test("round5 perf: full-text scans stay linear on auth-dense 500KB input", () => {
  const t0 = Date.now();
  const d = classifyTask("auth ".repeat(100000)); // 500KB, risk scans full text past cap
  assert.ok(Date.now() - t0 < 5000, `auth flood took ${Date.now() - t0}ms`);
  assert.equal(d.risk, "high");
  assert.equal(d.truncated, true);
});
