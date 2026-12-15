import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolation: HAQI_HOME must be set BEFORE any dist module is imported, because
// src/paths.ts evaluates PATHS (state/logs/.pi-agent) at module load. Static
// imports of dist modules would load PATHS first, so every dist import below
// is dynamic and happens after this assignment (top-level await, ESM tests).
const tmpDirs = [];
function makeTmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const haqiHome = makeTmp("haqi-home-");
process.env.HAQI_HOME = haqiHome;

const { WorkflowController } = await import("../dist/workflow-controller.js");
const { MockRunner } = await import("../dist/runtime/mock-runner.js");
const { HarnessLogger } = await import("../dist/logger.js");
const { createRecord, transition, loadWorkflow } = await import("../dist/workflow-state.js");
const { defaultRunConfig } = await import("../dist/approvals.js");
const verificationMod = await import("../dist/verification.js");
const { discoverChecks, runVerification, verificationStatus } = verificationMod;
const { browserWarranted } = await import("../dist/browser.js");
const { previewPr, createPr } = await import("../dist/pr.js");

after(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpTarget(withPkg = true) {
  const dir = makeTmp("haqi-test-");
  if (withPkg) {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "x",
        scripts: {
          test: "node -e \"\"",
          typecheck: "node -e \"\"",
          e2e: "playwright test",
          "test:e2e": "playwright test",
        },
      }),
    );
  }
  return dir;
}

// WorkflowController captures a routing-time baseline on the first
// changedFiles call and diffs later captures against it, so fakes must be
// sequence-based: first call (baseline) returns [], later calls return the
// files the implementation "changed".
function sequenceChangedFiles(laterFiles) {
  let calls = 0;
  return async () => (calls++ === 0 ? [] : [...laterFiles]);
}

function controller(runner, extra = {}) {
  // Per-test isolation: drop any persisted workflow left by a previous test
  // so each test's start() begins from a clean slate (single active workflow).
  rmSync(join(haqiHome, "state", "workflow.json"), { force: true });
  return new WorkflowController({
    runner,
    browserVerifier: { verify: async () => ({ status: "skipped", reason: "test" }) },
    logger: new HarnessLogger(() => {}),
    changedFiles: sequenceChangedFiles(["src/api.ts"]),
    verify: async () => [{ name: "test", command: "npm run test", status: "passed", detail: "ok" }],
    ...extra,
  });
}

function countingBrowserVerifier(result = { status: "performed", reason: "counting fake UI check" }) {
  const verifier = {
    calls: [],
    verify: async (...args) => {
      verifier.calls.push(args);
      return result;
    },
  };
  return verifier;
}

test("illegal transition throws (cannot skip gates)", () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(), config: defaultRunConfig("matt", { targetCwd: "" }) });
  assert.throws(() => transition(rec, "implementing"));
  assert.throws(() => transition(rec, "awaiting_manual_review"));
  assert.throws(() => transition(rec, "completed"));
});

test("planning -> implementing throws while plan approval is required and not granted", () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(), config: defaultRunConfig("matt", { targetCwd: "" }) });
  assert.equal(rec.config.requirePlanApproval, true);
  assert.equal(rec.config.planApproved, false);
  transition(rec, "routing");
  transition(rec, "investigating");
  transition(rec, "planning");
  assert.throws(() => transition(rec, "implementing"), /plan approval is required/);
  assert.equal(rec.state, "planning");
});

test("creating_pr throws for plan-only workflows even with a report", () => {
  const rec = createRecord({
    task: "x",
    targetCwd: tmpTarget(),
    config: defaultRunConfig("matt", { targetCwd: "", mode: "plan", requirePlanApproval: false }),
  });
  transition(rec, "routing");
  transition(rec, "investigating");
  transition(rec, "planning");
  transition(rec, "awaiting_manual_review");
  rec.report = "REPORT (plan only)";
  assert.throws(() => transition(rec, "creating_pr"), /plan-only/);
  assert.equal(rec.state, "awaiting_manual_review");
});

test("creating_pr throws without an implementation report, succeeds once reported", () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(), config: defaultRunConfig("karpathy", { targetCwd: "" }) });
  transition(rec, "routing");
  transition(rec, "investigating");
  transition(rec, "planning");
  transition(rec, "awaiting_manual_review");
  assert.throws(() => transition(rec, "creating_pr"), /no implementation report/);
  assert.equal(rec.state, "awaiting_manual_review");
  rec.report = "REPORT";
  transition(rec, "creating_pr");
  assert.equal(rec.state, "creating_pr");
});

test("matt run pauses at plan approval; resume --approve-plan continues to manual review", async () => {
  const runner = new MockRunner();
  const c = controller(runner);
  const target = tmpTarget();
  const rec = await c.start("Implement backend API endpoint for invoices", { targetCwd: target });
  assert.equal(rec.agent, "matt");
  assert.equal(rec.state, "awaiting_plan_approval");
  assert.equal(runner.calls.some((r) => r.phase === "implement"), false);
  // persisted
  const loaded = loadWorkflow();
  assert.equal(loaded.id, rec.id);
  assert.equal(loaded.state, "awaiting_plan_approval");
  // resume with approval
  const done = await c.resume({ approvePlan: true });
  assert.equal(done.state, "awaiting_manual_review");
  assert.equal(runner.calls.some((r) => r.phase === "implement"), true);
});

test("resume without approval throws and state stays awaiting_plan_approval", async () => {
  const runner = new MockRunner();
  const c = controller(runner);
  const rec = await c.start("Implement backend API endpoint for invoices", { targetCwd: tmpTarget() });
  assert.equal(rec.agent, "matt");
  assert.equal(rec.state, "awaiting_plan_approval");
  await assert.rejects(() => c.resume({}), /Plan approval required/);
  const loaded = loadWorkflow();
  assert.equal(loaded.id, rec.id);
  assert.equal(loaded.state, "awaiting_plan_approval");
  assert.equal(runner.calls.some((r) => r.phase === "implement"), false);
});

test("pstack large task pauses at plan approval without implementing", async () => {
  const runner = new MockRunner();
  const c = controller(runner);
  const rec = await c.start("Large multi-stage architecture migration across multiple components, autonomous end-to-end", {
    targetCwd: tmpTarget(),
  });
  assert.equal(rec.agent, "pstack");
  assert.equal(rec.state, "awaiting_plan_approval");
  assert.equal(runner.calls.some((r) => r.phase === "investigate"), true);
  assert.equal(runner.calls.some((r) => r.phase === "plan"), true);
  assert.equal(runner.calls.some((r) => r.phase === "implement"), false);
  const loaded = loadWorkflow();
  assert.equal(loaded.id, rec.id);
  assert.equal(loaded.state, "awaiting_plan_approval");
});

test("karpathy small task goes straight through (no plan approval by default)", async () => {
  const runner = new MockRunner();
  const c = controller(runner);
  const rec = await c.start("Fix a typo and adjust button color", { targetCwd: tmpTarget() });
  assert.equal(rec.agent, "karpathy");
  assert.equal(rec.state, "awaiting_manual_review");
  assert.equal(rec.config.requirePlanApproval, false);
});

test("plan-only mode never implements", async () => {
  const runner = new MockRunner();
  const c = controller(runner);
  const rec = await c.planOnly("Implement backend API endpoint", { targetCwd: tmpTarget() });
  assert.equal(rec.state, "awaiting_manual_review");
  assert.equal(runner.calls.some((r) => r.phase === "implement"), false);
  assert.ok(rec.plan.includes("PLAN"));
});

test("verification failure is surfaced at manual review, not hidden", async () => {
  const runner = new MockRunner();
  const c = controller(runner, {
    verify: async () => [{ name: "test", command: "npm run test", status: "failed", detail: "1 failing", exitCode: 1 }],
  });
  const rec = await c.start("Fix a typo", { targetCwd: tmpTarget() });
  assert.equal(rec.agent, "karpathy");
  assert.equal(rec.state, "awaiting_manual_review");
  assert.equal(rec.checks[0].name, "test");
  assert.equal(rec.checks[0].status, "failed");
  const loaded = loadWorkflow();
  assert.equal(loaded.id, rec.id);
  assert.equal(loaded.state, "awaiting_manual_review");
  assert.equal(loaded.checks[0].status, "failed");
});

test("warranted UI change calls browser verifier once and records browser_verification", async () => {
  const runner = new MockRunner();
  const browserVerifier = countingBrowserVerifier();
  const c = controller(runner, {
    browserVerifier,
    changedFiles: sequenceChangedFiles(["src/components/Button.tsx"]),
  });
  const rec = await c.start("Fix a typo and adjust button color", { targetCwd: tmpTarget() });
  assert.equal(browserVerifier.calls.length, 1);
  assert.equal(rec.config.browserVerificationEnabled, true);
  assert.equal(rec.config.browserVerificationWarranted, true);
  assert.equal(rec.browser.status, "performed");
  assert.ok(rec.history.some((h) => h.state === "browser_verification"), "history must include browser_verification");
  assert.equal(rec.state, "awaiting_manual_review");
});

test("browser verification disabled (browserEnabled:false) never calls the verifier", async () => {
  const runner = new MockRunner();
  const browserVerifier = countingBrowserVerifier();
  const c = controller(runner, {
    browserVerifier,
    changedFiles: sequenceChangedFiles(["src/components/Button.tsx"]),
  });
  const rec = await c.start("Fix a typo and adjust button color", { targetCwd: tmpTarget(), browserEnabled: false });
  assert.equal(browserVerifier.calls.length, 0);
  assert.equal(rec.config.browserVerificationEnabled, false);
  assert.equal(rec.config.browserVerificationWarranted, false);
  assert.equal(rec.browser.status, "skipped");
  assert.equal(rec.history.some((h) => h.state === "browser_verification"), false);
  assert.equal(rec.state, "awaiting_manual_review");
});

test("verification discovery blocks playwright/e2e scripts", () => {
  const dir = tmpTarget();
  const d = discoverChecks(dir);
  assert.deepEqual([...d.scripts].sort(), ["test", "typecheck"]);
  assert.deepEqual([...d.blocked].sort(), ["e2e", "test:e2e"]);
  const d2 = discoverChecks(dir, true);
  assert.deepEqual([...d2.scripts].sort(), ["e2e", "test", "test:e2e", "typecheck"]);
  assert.deepEqual(d2.blocked, []);
});

test("playwright via pretest lifecycle script is blocked and never run", async () => {
  const dir = makeTmp("haqi-pretest-");
  // The pretest command mentions playwright (so it must be blocked) and leaves
  // a marker file if it is ever executed. npm auto-runs `pretest` before
  // `test`, so merely listing pretest as blocked is not enough: running the
  // whitelisted `test` script must not trigger the lifecycle hook either.
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "x",
      scripts: {
        pretest: "node -e \"require('fs').writeFileSync('PRETEST_RAN','x')\" # playwright",
        test: "node -e \"\"",
        typecheck: "node -e \"\"",
      },
    }),
  );
  const d = discoverChecks(dir);
  assert.ok(d.blocked.includes("pretest"), `expected pretest in blocked, got blocked=${JSON.stringify(d.blocked)}`);
  assert.equal(d.scripts.includes("pretest"), false);
  const results = await runVerification(dir);
  assert.equal(results.some((r) => r.name === "pretest" && r.command !== null), false);
  assert.equal(results.some((r) => r.name === "pretest" && r.status === "passed"), false);
  assert.equal(results.some((r) => r.command && /playwright/i.test(r.command)), false);
  assert.equal(
    existsSync(join(dir, "PRETEST_RAN")),
    false,
    "pretest lifecycle script must never execute during verification (npm runs it automatically before test)",
  );
});

test("whitelisted script referencing a blocked script transitively is blocked and never run", async () => {
  const dir = makeTmp("haqi-transitive-");
  // `test` itself names no blocked tool, but it runs `e2e2`, whose body
  // mentions playwright. Blocking must propagate through the npm-run chain.
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "x",
      scripts: {
        test: "npm run e2e2",
        e2e2: "node -e \"require('fs').writeFileSync('E2E2_RAN','x')\" && playwright test",
      },
    }),
  );
  const d = discoverChecks(dir);
  assert.deepEqual([...d.scripts].sort(), []);
  assert.deepEqual([...d.blocked].sort(), ["e2e2", "test"]);
  const results = await runVerification(dir);
  assert.equal(results.some((r) => r.name === "test" && r.command !== null), false);
  assert.equal(results.some((r) => r.status === "passed"), false);
  assert.equal(
    existsSync(join(dir, "E2E2_RAN")),
    false,
    "transitively referenced blocked script must never execute during verification",
  );
});

test("verificationStatus: all-skipped checks are not_verified, not a pass", async () => {
  assert.equal(typeof verificationStatus, "function", "dist/verification.js must export verificationStatus()");
  const skipped = [
    { name: "test", command: null, status: "skipped", detail: "skipped" },
    { name: "e2e", command: null, status: "skipped", detail: "Blocked by harness policy" },
  ];
  assert.equal(verificationStatus(skipped), "not_verified");
  // Precedence: any failure dominates; one pass (and no failure) passes;
  // no checks at all is not_verified, never a vacuous pass.
  const passed = { name: "test", command: "npm run test", status: "passed", detail: "ok" };
  const failed = { name: "test", command: "npm run test", status: "failed", detail: "boom" };
  assert.equal(verificationStatus([passed, failed]), "failed");
  assert.equal(verificationStatus([failed, skipped[0]]), "failed");
  assert.equal(verificationStatus([skipped[0], passed]), "passed");
  assert.equal(verificationStatus([]), "not_verified");
  // Same conclusion via the real discovery/runner path: a target whose only
  // scripts are blocked E2E yields only skipped results.
  const dir = makeTmp("haqi-allskipped-");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", scripts: { e2e: "playwright test", "test:e2e": "playwright test" } }),
  );
  const results = await runVerification(dir);
  assert.ok(results.length > 0, "runVerification should report the blocked scripts as skipped entries");
  assert.ok(results.every((r) => r.status === "skipped"), `expected all skipped, got ${JSON.stringify(results)}`);
  assert.equal(verificationStatus(results), "not_verified");
});

test("real verification runs whitelisted npm test", async () => {
  const dir = tmpTarget();
  const results = await runVerification(dir);
  const t = results.find((r) => r.name === "test");
  assert.equal(t.status, "passed");
  // e2e appears only as a blocked/skipped entry, never actually executed
  assert.equal(results.some((r) => r.name === "e2e" && r.command !== null), false);
  assert.equal(results.find((r) => r.name === "e2e")?.status, "skipped");
});

test("browser verification is conditional", () => {
  assert.equal(browserWarranted(["src/api.ts"], "Fix backend bug"), false);
  assert.equal(browserWarranted(["src/components/Button.tsx"], "Fix backend bug"), true);
  assert.equal(browserWarranted([], "nothing"), false);
});

test("PR preview works and creation requires explicit authorization", async () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(false), config: defaultRunConfig("karpathy", { targetCwd: "" }) });
  rec.agent = "karpathy";
  rec.state = "awaiting_manual_review";
  const preview = await previewPr(rec);
  assert.equal(preview.ready, false);
  for (const needle of [
    "not a git repository",
    "no git remote",
    "no plan recorded",
    "no report recorded",
    "no passed verification checks",
  ]) {
    assert.ok(
      preview.blockers.some((b) => b.includes(needle)),
      `expected a PR blocker containing "${needle}", got ${JSON.stringify(preview.blockers)}`,
    );
  }
  await assert.rejects(() => createPr(rec), /not authorized/);
});

test("authorized PR creation rejects with blocker text when preview is not ready (non-git target)", async () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(false), config: defaultRunConfig("karpathy", { targetCwd: "" }) });
  rec.agent = "karpathy";
  rec.state = "awaiting_manual_review";
  rec.config.prAuthorized = true;
  const preview = await previewPr(rec);
  assert.equal(preview.ready, false);
  assert.ok(preview.blockers.length > 0, "non-git target must produce PR blockers");
  await assert.rejects(
    () => createPr(rec),
    (err) => {
      assert.match(err.message, /Not ready/);
      assert.ok(
        preview.blockers.some((b) => err.message.includes(b)),
        `error must carry blocker text from preview ${JSON.stringify(preview.blockers)}, got: ${err.message}`,
      );
      return true;
    },
  );
});
