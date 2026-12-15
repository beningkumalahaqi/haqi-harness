import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowController } from "../dist/workflow-controller.js";
import { MockRunner } from "../dist/runtime/mock-runner.js";
import { HarnessLogger } from "../dist/logger.js";
import { createRecord, transition, loadWorkflow, saveWorkflow } from "../dist/workflow-state.js";
import { defaultRunConfig } from "../dist/approvals.js";
import { discoverChecks, runVerification } from "../dist/verification.js";
import { browserWarranted } from "../dist/browser.js";
import { previewPr } from "../dist/pr.js";

function tmpTarget(withPkg = true) {
  const dir = mkdtempSync(join(tmpdir(), "haqi-test-"));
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

function controller(runner, extra = {}) {
  return new WorkflowController({
    runner,
    browserVerifier: { verify: async () => ({ status: "skipped", reason: "test" }) },
    logger: new HarnessLogger(),
    changedFiles: async () => ["src/api.ts"],
    verify: async () => [{ name: "test", command: "npm run test", status: "passed", detail: "ok" }],
    ...extra,
  });
}

test("illegal transition throws (cannot skip gates)", () => {
  const rec = createRecord({ task: "x", targetCwd: tmpTarget(), config: defaultRunConfig("matt", { targetCwd: "" }) });
  assert.throws(() => transition(rec, "implementing"));
  assert.throws(() => transition(rec, "awaiting_manual_review"));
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

test("verification discovery blocks playwright/e2e scripts", () => {
  const dir = tmpTarget();
  const d = discoverChecks(dir);
  assert.deepEqual(d.scripts.sort(), ["test", "typecheck"]);
  assert.ok(d.blocked.includes("e2e") || d.blocked.includes("test:e2e"));
  const d2 = discoverChecks(dir, true);
  assert.ok(!d2.blocked.length);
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
  assert.ok(Array.isArray(preview.blockers));
  await assert.rejects(() => import("../dist/pr.js").then((m) => m.createPr(rec)), /not authorized/);
});
