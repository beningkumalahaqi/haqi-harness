import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Isolation: HAQI_HOME must be set BEFORE any dist module is imported, because
// src/paths.ts evaluates PATHS (state/logs/.pi-agent) at module load. Static
// imports of dist modules would load PATHS first, so every dist import below
// is dynamic and happens after this assignment (top-level await, ESM tests).
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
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
const { createRecord, transition, loadWorkflow, saveWorkflow, withWorkflowLock } = await import("../dist/workflow-state.js");
const { defaultRunConfig } = await import("../dist/approvals.js");
const verificationMod = await import("../dist/verification.js");
const { discoverChecks, runVerification, verificationStatus } = verificationMod;
const { browserWarranted } = await import("../dist/browser.js");
const { previewPr, createPr, treeSignature } = await import("../dist/pr.js");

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

/** Init a git repo (main branch, local identity) at `dir` (must not exist yet or be empty). */
function initGitRepo(dir) {
  execFileSync("git", ["init", "-b", "main", dir], { encoding: "utf8" });
  execFileSync("git", ["-C", dir, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", dir, "config", "commit.gpgsign", "false"]);
}
function gitIn(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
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

test("baseline: pre-existing dirty files are excluded from reported changedFiles", async () => {
  let calls = 0;
  const changedFiles = async () => (calls++ === 0 ? ["old.ts"] : ["old.ts", "new.ts"]);
  // Baseline diffing only applies when the target is a git repo
  // (baselineAvailable); tmpTarget() is not one, so inject the probe.
  const c = controller(new MockRunner(), { changedFiles, isGitRepo: async () => true });
  const rec = await c.start("Fix a typo", { targetCwd: tmpTarget() });
  assert.equal(rec.agent, "karpathy");
  assert.deepEqual(rec.changedFilesBaseline, ["old.ts"]);
  assert.deepEqual(rec.changedFiles, ["new.ts"]);
  assert.deepEqual(loadWorkflow().changedFiles, ["new.ts"]);
});

test("PR authorization is consumed synchronously: a second createPr is not authorized", async () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(false), config: defaultRunConfig("karpathy", { targetCwd: "" }) });
  rec.agent = "karpathy";
  rec.state = "awaiting_manual_review";
  rec.config.prAuthorized = true;
  await assert.rejects(() => createPr(rec), /Not ready/);
  assert.equal(rec.config.prAuthorized, false, "createPr must consume prAuthorized at entry, before any await");
  await assert.rejects(() => createPr(rec), /not authorized/);
});

test("resume clears a stale persisted prAuthorized before anything else", async () => {
  const c = controller(new MockRunner());
  const rec = await c.start("Fix a typo", { targetCwd: tmpTarget() });
  assert.equal(rec.state, "awaiting_manual_review");
  const loaded = loadWorkflow();
  loaded.config.prAuthorized = true;
  saveWorkflow(loaded);
  const resumed = await c.resume({});
  assert.equal(resumed.state, "awaiting_manual_review");
  assert.equal(resumed.config.prAuthorized, false);
  assert.equal(loadWorkflow().config.prAuthorized, false, "cleared flag must be persisted, not just in memory");
});

test("resume --reverify re-runs verification in place at awaiting_manual_review", async () => {
  let verifyCalls = 0;
  const c = controller(new MockRunner(), {
    verify: async () => {
      verifyCalls++;
      return [{ name: "test", command: "npm run test", status: "passed", detail: `run${verifyCalls}` }];
    },
  });
  const rec = await c.start("Fix a typo", { targetCwd: tmpTarget() });
  assert.equal(rec.state, "awaiting_manual_review");
  assert.equal(rec.checks[0].detail, "run1");
  const again = await c.resume({ reverify: true });
  assert.equal(verifyCalls, 2, "reverify must re-run verification");
  assert.equal(again.state, "awaiting_manual_review", "reverify stays at the review gate (no transition)");
  assert.equal(again.checks[0].detail, "run2");
});

test("saveWorkflow lockfile: fresh lock times out after 5s; stale lock (>30s) is broken", () => {
  // Subprocess with its OWN HAQI_HOME: PATHS is evaluated at import, so the
  // in-process haqiHome cannot be repointed. The fresh-lock phase spins ~5s.
  const lockHome = makeTmp("haqi-lock-");
  const stateDir = join(lockHome, "state");
  mkdirSync(stateDir, { recursive: true });
  const lockPath = join(stateDir, "workflow.lock");
  writeFileSync(lockPath, `${process.pid}\n`);
  const child = () => {
    const body = [
      `const { createRecord, saveWorkflow, loadWorkflow } = await import(process.env.HAQI_TEST_STATE);`,
      `const { defaultRunConfig } = await import(process.env.HAQI_TEST_APPROVALS);`,
      `const rec = createRecord({ task: "x", targetCwd: process.env.HAQI_TEST_TARGET, config: defaultRunConfig("karpathy", { targetCwd: "" }) });`,
      `try { saveWorkflow(rec); console.log(JSON.stringify({ ok: true, rev: loadWorkflow()?.rev ?? null })); }`,
      `catch (e) { console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) })); }`,
    ].join("\n");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", body], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        HAQI_HOME: lockHome,
        HAQI_TEST_STATE: `file://${join(repoRoot, "dist", "workflow-state.js")}`,
        HAQI_TEST_APPROVALS: `file://${join(repoRoot, "dist", "approvals.js")}`,
        HAQI_TEST_TARGET: tmpTarget(false),
      },
    });
    return JSON.parse(out.trim().split("\n").at(-1));
  };
  // Fresh lock: saveWorkflow must spin ~5s then throw, without clobbering state.
  const fresh = child();
  assert.equal(fresh.ok, false);
  assert.match(fresh.error, /Timed out after 5000ms acquiring workflow lock/);
  assert.equal(existsSync(lockPath), true, "fresh lock must not be broken by the timed-out writer");
  // Stale lock (mtime >30s ago): broken immediately, save succeeds, lock released, rev=1.
  const stale = new Date(Date.now() - 31_000);
  utimesSync(lockPath, stale, stale);
  const broken = child();
  assert.equal(broken.ok, true, `stale-lock save should succeed, got ${JSON.stringify(broken)}`);
  assert.equal(broken.rev, 1);
  assert.equal(existsSync(lockPath), false, "lock must be released after a successful save");
});

test("createPr pins HEAD: rejects when HEAD moves after preview; pushes by SHA on the happy path", async () => {
  const realGit = execFileSync(process.platform === "darwin" ? "/usr/bin/which" : "which", ["git"], { encoding: "utf8" }).trim();
  const work = makeTmp("haqi-headpin-");
  const repo = join(work, "repo");
  const bare = join(work, "origin.git");
  const shimDir = join(work, "shims");
  mkdirSync(shimDir, { recursive: true });
  const gitLog = join(work, "git.log");
  const ghLog = join(work, "gh.log");
  const headCount = join(work, "head-count");
  const run = (args, cwd = repo) => execFileSync(realGit, ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  execFileSync(realGit, ["init", "-b", "main", repo], { encoding: "utf8" });
  run(["config", "user.email", "test@example.invalid"]);
  run(["config", "user.name", "Test"]);
  run(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  run(["add", "."]);
  run(["commit", "-m", "base"]);
  run(["checkout", "-b", "feature"]);
  writeFileSync(join(repo, "change.txt"), "change\n");
  run(["add", "."]);
  run(["commit", "-m", "change"]);
  const headSha = run(["rev-parse", "HEAD"]);
  execFileSync(realGit, ["init", "--bare", bare], { encoding: "utf8" });
  run(["remote", "add", "origin", bare]);
  run(["push", "origin", "main"]); // previewPr fetches origin/main; bare must have it

  // git shim: log argv; in "moved" mode, `rev-parse HEAD` calls after the
  // first 3 return a bogus SHA. One previewPr makes exactly 3 plain
  // `rev-parse HEAD` calls (start pin, verification-binding check, end pin),
  // so the counter is reset before createPr and only its post-preview
  // pin-check (4th call) sees the bogus SHA.
  writeFileSync(
    join(shimDir, "git"),
    [
      "#!/bin/sh",
      `echo "$@" >> ${JSON.stringify(gitLog)}`,
      `if [ "$3" = "rev-parse" ] && [ "$4" = "HEAD" ] && [ "$HAQI_HEAD_MODE" = "moved" ]; then`,
      `  c=0; [ -f ${JSON.stringify(headCount)} ] && c=$(cat ${JSON.stringify(headCount)}); c=$((c+1)); echo "$c" > ${JSON.stringify(headCount)}`,
      `  if [ "$c" -ge 4 ]; then echo "ffffffffffffffffffffffffffffffffffffffff"; exit 0; fi`,
      "fi",
      `exec ${JSON.stringify(realGit)} "$@"`,
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(shimDir, "gh"),
    ["#!/bin/sh", `echo "$@" >> ${JSON.stringify(ghLog)}`, `echo "https://example.invalid/pr/1"`, ""].join("\n"),
  );
  chmodSync(join(shimDir, "git"), 0o755);
  chmodSync(join(shimDir, "gh"), 0o755);

  const makeRecord = () => {
    const rec = createRecord({ task: "change thing", targetCwd: repo, config: defaultRunConfig("karpathy", { targetCwd: "" }) });
    rec.agent = "karpathy";
    rec.state = "awaiting_manual_review";
    rec.plan = "PLAN";
    rec.report = "REPORT";
    rec.checks = [{ name: "test", command: "npm run test", status: "passed", detail: "ok" }];
    // Verification binding (previewPr blocks without it): checks attest to
    // this exact HEAD and clean-tree signature (sha256 of "" porcelain).
    rec.verifiedHeadSha = headSha;
    rec.verifiedTreeHash = createHash("sha256").update("").digest("hex"); // sha256("") = e3b0…b855 (clean tree)
    rec.verifiedAt = new Date().toISOString();
    rec.config.prAuthorized = true;
    return rec;
  };

  const saved = { PATH: process.env.PATH, HAQI_HEAD_MODE: process.env.HAQI_HEAD_MODE };
  try {
    process.env.PATH = `${shimDir}:${saved.PATH}`;
    // HEAD-moved case: preview is ready, but HEAD changes before push.
    process.env.HAQI_HEAD_MODE = "moved";
    rmSync(headCount, { force: true });
    rmSync(ghLog, { force: true });
    const recMoved = makeRecord();
    const movedPreview = await previewPr(recMoved);
    assert.equal(movedPreview.ready, true, `setup record must be PR-ready, blockers: ${JSON.stringify(movedPreview.blockers)}`);
    assert.equal(movedPreview.headSha, headSha, "preview must pin the real HEAD sha");
    rmSync(headCount, { force: true }); // createPr's own preview again gets 3 real calls; the 4th (pin check) lies
    await assert.rejects(() => createPr(recMoved), /HEAD moved during PR creation/);
    assert.equal(existsSync(ghLog), false, "gh must never run when HEAD moved");
    // Happy path: push by pinned SHA (never symbolic HEAD), then gh creates the PR.
    process.env.HAQI_HEAD_MODE = "normal";
    writeFileSync(gitLog, "");
    const recOk = makeRecord();
    const { url } = await createPr(recOk);
    assert.equal(url, "https://example.invalid/pr/1");
    const log = readFileSync(gitLog, "utf8");
    assert.ok(log.includes(`push -u origin ${headSha}:refs/heads/feature`), `push must pin the previewed SHA, git log:\n${log}`);
    assert.equal(log.includes("HEAD:refs/heads/feature"), false, "push must never use symbolic HEAD");
    assert.ok(existsSync(ghLog) && readFileSync(ghLog, "utf8").includes("pr create"), "fake gh must log the PR creation");
    assert.equal(execFileSync(realGit, ["--git-dir", bare, "rev-parse", "refs/heads/feature"], { encoding: "utf8" }).trim(), headSha);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.HAQI_HEAD_MODE === undefined) delete process.env.HAQI_HEAD_MODE;
    else process.env.HAQI_HEAD_MODE = saved.HAQI_HEAD_MODE;
  }
});

// --- round 4: rev CAS + run lock -------------------------------------------

test("saveWorkflow CAS: stale copy throws /stale workflow save/; rev monotonic across saves", () => {
  const statePath = join(haqiHome, "state", "workflow.json");
  rmSync(statePath, { force: true });
  try {
    const rec = createRecord({ task: "x", targetCwd: tmpTarget(false), config: defaultRunConfig("karpathy", { targetCwd: "" }) });
    const staleCopy = structuredClone(rec); // loaded at rev 0, before rec saves
    saveWorkflow(rec);
    assert.equal(rec.rev, 1);
    assert.throws(() => saveWorkflow(staleCopy), /stale workflow save/);
    assert.equal(staleCopy.rev, 0, "rejected stale save must not increment the copy's rev");
    const revs = [rec.rev];
    saveWorkflow(rec);
    revs.push(rec.rev);
    saveWorkflow(rec);
    revs.push(rec.rev);
    assert.deepEqual(revs, [1, 2, 3], "rev must increase monotonically per sequential save");
    assert.equal(loadWorkflow().rev, 3);
  } finally {
    rmSync(statePath, { force: true });
  }
});

test("withWorkflowLock breaks a runlock whose holder pid is dead and runs fn quickly", async () => {
  const stateDir = join(haqiHome, "state");
  const runlockPath = join(stateDir, "workflow.runlock");
  mkdirSync(stateDir, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", "0"]);
  assert.ok(Number.isInteger(dead.pid) && dead.pid > 0, "spawnSync must report the dead child's pid");
  writeFileSync(runlockPath, `${dead.pid}\ndead-token\n${new Date().toISOString()}\n`);
  try {
    const t0 = Date.now();
    const val = await withWorkflowLock(async () => "ran");
    assert.equal(val, "ran");
    assert.ok(Date.now() - t0 < 2000, `dead-pid lock must break quickly, took ${Date.now() - t0}ms`);
    assert.equal(existsSync(runlockPath), false, "runlock must be released after fn");
  } finally {
    rmSync(runlockPath, { force: true });
  }
});

test("withWorkflowLock times out after 5s on a live-pid runlock", async () => {
  const stateDir = join(haqiHome, "state");
  const runlockPath = join(stateDir, "workflow.runlock");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(runlockPath, `${process.pid}\nlive-token\n${new Date().toISOString()}\n`);
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => withWorkflowLock(async () => "never"),
      /Timed out after 5000ms acquiring workflow run lock/,
    );
    assert.ok(Date.now() - t0 >= 4000, `must wait for the 5s timeout, took ${Date.now() - t0}ms`);
  } finally {
    rmSync(runlockPath, { force: true });
  }
});

// --- round 4: tree signature -------------------------------------------------

test("treeSignature: staged vs unstaged same content give equal signatures; clean = sha256('')", async () => {
  const repo = join(makeTmp("haqi-tree-"), "repo");
  initGitRepo(repo);
  writeFileSync(join(repo, "base.txt"), "base\n");
  gitIn(repo, ["add", "."]);
  gitIn(repo, ["commit", "-m", "base"]);
  const cleanSig = await treeSignature(repo);
  assert.equal(cleanSig, createHash("sha256").update("").digest("hex"));

  writeFileSync(join(repo, "base.txt"), "changed\n");
  const unstagedSig = await treeSignature(repo);
  assert.ok(unstagedSig && unstagedSig !== cleanSig, "content change must change the signature");
  gitIn(repo, ["add", "base.txt"]);
  const stagedSig = await treeSignature(repo);
  assert.equal(stagedSig, unstagedSig, "staging the same content must not change the signature");
});

test("treeSignature/preview: untracked edits change signature + block preview; skip-worktree blocks", async () => {
  const work = makeTmp("haqi-tree-pr-");
  const repo = join(work, "repo");
  const bare = join(work, "origin.git");
  initGitRepo(repo);
  writeFileSync(join(repo, "base.txt"), "base\n");
  gitIn(repo, ["add", "."]);
  gitIn(repo, ["commit", "-m", "base"]);
  execFileSync("git", ["init", "--bare", bare], { encoding: "utf8" });
  gitIn(repo, ["remote", "add", "origin", bare]);
  gitIn(repo, ["push", "origin", "main"]);
  gitIn(repo, ["checkout", "-b", "feature"]);
  writeFileSync(join(repo, "change.txt"), "change\n");
  gitIn(repo, ["add", "."]);
  gitIn(repo, ["commit", "-m", "change"]);
  const headSha = gitIn(repo, ["rev-parse", "HEAD"]);
  const cleanSig = await treeSignature(repo);
  assert.ok(cleanSig);

  const rec = createRecord({ task: "change thing", targetCwd: repo, config: defaultRunConfig("karpathy", { targetCwd: "" }) });
  rec.agent = "karpathy";
  rec.state = "awaiting_manual_review";
  rec.plan = "PLAN";
  rec.report = "REPORT";
  rec.checks = [{ name: "test", command: "npm run test", status: "passed", detail: "ok" }];
  rec.verifiedHeadSha = headSha;
  rec.verifiedTreeHash = cleanSig;
  rec.verifiedAt = new Date().toISOString();
  const cleanPreview = await previewPr(rec);
  assert.equal(cleanPreview.ready, true, `fixture must start PR-ready, blockers: ${JSON.stringify(cleanPreview.blockers)}`);

  // Untracked file: signature changes and preview is blocked.
  writeFileSync(join(repo, "untracked.txt"), "hello\n");
  const sig1 = await treeSignature(repo);
  assert.ok(sig1 && sig1 !== cleanSig, "adding an untracked file must change the signature");
  const dirtyPreview = await previewPr(rec);
  assert.equal(dirtyPreview.ready, false);
  assert.ok(
    dirtyPreview.blockers.some((b) => /uncommitted changes|changed since verification/.test(b)),
    `expected dirty/tree-changed blocker, got ${JSON.stringify(dirtyPreview.blockers)}`,
  );

  // Editing the untracked file changes the signature again.
  writeFileSync(join(repo, "untracked.txt"), "hello again\n");
  const sig2 = await treeSignature(repo);
  assert.ok(sig2 && sig2 !== sig1 && sig2 !== cleanSig, "editing untracked content must change the signature");
  rmSync(join(repo, "untracked.txt"), { force: true });
  assert.equal(await treeSignature(repo), cleanSig, "removing the untracked file restores the clean signature");

  // skip-worktree on a tracked file: preview blocks even though tree is "clean".
  gitIn(repo, ["update-index", "--skip-worktree", "base.txt"]);
  try {
    const skipPreview = await previewPr(rec);
    assert.equal(skipPreview.ready, false);
    assert.ok(
      skipPreview.blockers.some((b) => /skip-worktree/.test(b)),
      `expected a skip-worktree blocker, got ${JSON.stringify(skipPreview.blockers)}`,
    );
  } finally {
    gitIn(repo, ["update-index", "--no-skip-worktree", "base.txt"]);
  }
});

// --- round 4: subdir baseline (real git) --------------------------------------

test("subdir baseline: pre-dirty src/App.tsx modified during the run is reported", async () => {
  const repo = join(makeTmp("haqi-subdir-"), "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  initGitRepo(repo);
  const appPath = join(repo, "src", "App.tsx");
  writeFileSync(appPath, "v1\n");
  gitIn(repo, ["add", "."]);
  gitIn(repo, ["commit", "-m", "base"]);
  writeFileSync(appPath, "v2-dirty-before-run\n"); // pre-dirty: this is the routing-time baseline content

  const mock = new MockRunner();
  const runner = {
    calls: mock.calls,
    async run(req) {
      if (req.phase === "implement") writeFileSync(appPath, "v3-implemented\n");
      return mock.run(req);
    },
  };
  // changedFiles: undefined -> controller falls back to real changedFilesFromGit.
  const c = controller(runner, { changedFiles: undefined });
  const rec = await c.start("Fix a typo", { targetCwd: join(repo, "src") });
  assert.equal(rec.agent, "karpathy");
  assert.equal(rec.state, "awaiting_manual_review");
  assert.deepEqual(rec.changedFilesBaseline, ["src/App.tsx"], "baseline captured repo-relative paths for the subdir target");
  assert.ok(
    rec.changedFiles.some((f) => f.endsWith("App.tsx")),
    `pre-dirty file modified during the run must be reported, got ${JSON.stringify(rec.changedFiles)}`,
  );
});
