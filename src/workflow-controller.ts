import type { SpecialistId } from "./agents.js";
import { defaultRunConfig, type RunOptions } from "./approvals.js";
import { browserWarranted, changedFilesFromGit, type BrowserVerifier } from "./browser.js";
import type { HarnessLogger } from "./logger.js";
import { classifyTask } from "./router.js";
import type { SpecialistRunner } from "./runtime/runner-types.js";
import { hasFailures, runVerification } from "./verification.js";
import {
  createRecord,
  loadWorkflow,
  saveWorkflow,
  transition,
  type WorkflowRecord,
} from "./workflow-state.js";

export interface ControllerDeps {
  runner: SpecialistRunner;
  browserVerifier: BrowserVerifier;
  logger: HarnessLogger;
  /** Injectable for tests. */
  verify?: (cwd: string, opts: { allowE2e?: boolean }) => Promise<WorkflowRecord["checks"]>;
  changedFiles?: (cwd: string) => Promise<string[]>;
}

/**
 * Workflow controller: explicit state machine enforcing gates regardless of agent prompts.
 * Flow: routing -> investigating -> planning -> [awaiting_plan_approval] -> implementing
 *       -> testing -> verifying -> [browser_verification] -> awaiting_manual_review (STOP)
 * PR only via separate explicit `haqi pr --yes` path (see pr.ts).
 */
export class WorkflowController {
  constructor(private deps: ControllerDeps) {}

  private save(record: WorkflowRecord, note?: string): void {
    saveWorkflow(record);
    this.deps.logger.log("state", { workflowId: record.id, agent: record.agent ?? undefined, state: record.state, note });
  }

  private go(record: WorkflowRecord, next: Parameters<typeof transition>[1], note?: string): void {
    transition(record, next, note);
    this.save(record, note);
  }

  /**
   * Central failure path: record the error and mark the workflow failed via a legal
   * transition so history + timestamp are always written. Never assigns state directly.
   * If the current state has no legal ->failed edge, the failure is still recorded in
   * history (with timestamp) and persisted, and the original error is rethrown.
   */
  private fail(record: WorkflowRecord, err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    record.error = message;
    try {
      if (record.state !== "failed") {
        this.go(record, "failed", message);
      } else {
        this.save(record, message);
      }
    } catch {
      record.updatedAt = new Date().toISOString();
      record.history.push({ state: record.state, at: record.updatedAt, note: `failed: ${message}` });
      this.save(record, message);
    }
    throw err;
  }

  /** Clear every artifact/authorization a previous failed or cancelled attempt may have left behind. */
  private resetForRestart(record: WorkflowRecord): void {
    record.config.planApproved = false;
    record.config.prAuthorized = false;
    record.config.browserVerificationWarranted = false;
    record.error = undefined;
    record.plan = undefined;
    record.investigation = undefined;
    record.report = undefined;
    record.checks = [];
    record.browser = undefined;
    record.changedFiles = [];
    record.prUrl = undefined;
  }

  async start(task: string, opts: RunOptions): Promise<WorkflowRecord> {
    const decision = classifyTask(task, opts.agent);
    const record = createRecord({
      task,
      targetCwd: opts.targetCwd,
      agent: decision.agent,
      routeReason: decision.reason,
      ambiguous: decision.ambiguous,
      config: defaultRunConfig(decision.agent, opts),
    });
    this.go(record, "routing", decision.reason);
    return this.runFromInvestigating(record);
  }

  /** Plan-only run: stops at awaiting_manual_review with mode=plan (no implementation). */
  async planOnly(task: string, opts: RunOptions): Promise<WorkflowRecord> {
    return this.start(task, { ...opts, mode: "plan", requirePlanApproval: false });
  }

  /**
   * Resume the persisted workflow.
   * - awaiting_plan_approval + approvePlan -> continue implementing with stored plan
   * - awaiting_plan_approval without approval -> stays paused (throws with instructions)
   * - awaiting_manual_review / completed -> nothing to resume; create PR via `haqi pr`, or start fresh
   * - creating_pr (interrupted) -> back to awaiting_manual_review so the user can re-run `haqi pr`
   * - failed / cancelled -> clear stale artifacts/authorizations, restart from routing
   * - idle -> fresh routing, then the full flow
   * - mid-flight states -> re-enter legally; a stored approved plan is reused when present
   */
  async resume(opts: { approvePlan?: boolean } = {}): Promise<WorkflowRecord> {
    const record = loadWorkflow();
    if (!record) throw new Error("No persisted workflow to resume (state/workflow.json missing). Start with `haqi run`.");
    if (record.state === "awaiting_plan_approval") {
      if (!opts.approvePlan) {
        throw new Error("Plan approval required: re-run with `haqi resume --approve-plan` to approve, or `haqi status` to view the plan.");
      }
      return this.approvePlanAndContinue(record);
    }
    if (record.state === "awaiting_manual_review" || record.state === "completed") {
      return record; // paused at the review gate by design
    }
    if (record.state === "creating_pr") {
      // Interrupted PR creation: return to manual review instead of pushing again on resume.
      // The previous --yes authorization does not carry over; re-running `haqi pr --yes` re-authorizes.
      record.config.prAuthorized = false;
      this.go(record, "awaiting_manual_review", "PR creation interrupted; back to manual review (re-run `haqi pr --yes` to retry)");
      return record;
    }
    if (record.state === "failed" || record.state === "cancelled") {
      // Restart the same task from routing with no stale plan/report/approvals from the prior attempt.
      this.resetForRestart(record);
      this.go(record, "routing", "resume after failure/cancel");
      return this.runFromInvestigating(record);
    }
    // Reuse an already-approved stored plan when present (skips investigate + plan runner calls).
    const reusePlan = Boolean(record.config.planApproved && record.plan?.trim());
    if (record.state === "idle") {
      if (!record.agent) {
        const decision = classifyTask(record.task);
        record.agent = decision.agent;
        record.routeReason = decision.reason;
        record.ambiguous = decision.ambiguous;
      }
      record.error = undefined;
      this.go(record, "routing", "resume idle workflow as a fresh run");
      return this.runFromInvestigating(record, { reusePlan });
    }
    // Mid-flight state after interruption: re-enter via the only generic legal path (failed -> routing),
    // then pass through investigating/planning states before implementing.
    record.error = undefined;
    if (record.state !== "routing") {
      this.go(record, "failed", "interrupted mid-flight; resuming");
    }
    this.go(record, "routing", "resume interrupted workflow");
    return this.runFromInvestigating(record, { reusePlan });
  }

  async approvePlanAndContinue(record: WorkflowRecord): Promise<WorkflowRecord> {
    if (record.state !== "awaiting_plan_approval") {
      throw new Error(`Cannot approve plan: expected state=awaiting_plan_approval (current: ${record.state}).`);
    }
    if (record.config.mode !== "implement") {
      throw new Error("Cannot approve plan: mode=plan workflows do not implement; plan-only runs stop at awaiting_manual_review for review.");
    }
    if (!record.plan?.trim()) {
      throw new Error("Cannot approve plan: no plan recorded for this workflow.");
    }
    record.config.planApproved = true;
    this.go(record, "implementing", "plan approved");
    return this.implementAndFinish(record);
  }

  private async runFromInvestigating(record: WorkflowRecord, opts: { reusePlan?: boolean } = {}): Promise<WorkflowRecord> {
    const agent = record.agent as SpecialistId;
    try {
      if (!agent) throw new Error("No specialist agent routed for this workflow; cannot investigate.");
      this.go(record, "investigating", opts.reusePlan ? "resuming with the existing approved plan" : undefined);
      if (opts.reusePlan) {
        // Skip investigate + plan runner calls; still pass through planning legally before implementing.
        this.go(record, "planning", "reusing existing plan on resume");
      } else {
        const inv = await this.deps.runner.run({ agentId: agent, phase: "investigate", task: record.task, targetCwd: record.targetCwd, workflowId: record.id });
        record.investigation = inv.text;
        this.save(record, `investigation done (${inv.skillsLoaded.length} skills loaded)`);

        this.go(record, "planning");
        const plan = await this.deps.runner.run({
          agentId: agent, phase: "plan", task: record.task, targetCwd: record.targetCwd, workflowId: record.id, investigation: inv.text,
        });
        record.plan = plan.text;
        this.save(record, `plan done (${plan.skillsLoaded.length} skills loaded)`);
      }

      if (record.config.mode === "plan") {
        this.go(record, "awaiting_manual_review", "plan-only run stopped for review");
        return record;
      }

      if (record.config.requirePlanApproval && !record.config.planApproved) {
        this.go(record, "awaiting_plan_approval", "waiting for user approval (--approve-plan to continue)");
        return record;
      }
      this.go(record, "implementing");
      return this.implementAndFinish(record);
    } catch (err) {
      this.fail(record, err);
    }
  }

  private async implementAndFinish(record: WorkflowRecord): Promise<WorkflowRecord> {
    const agent = record.agent as SpecialistId;
    try {
      if (record.config.mode !== "implement") {
        throw new Error("Cannot implement: mode=plan workflows never implement; they stop at awaiting_manual_review for review.");
      }
      const impl = await this.deps.runner.run({
        agentId: agent, phase: "implement", task: record.task, targetCwd: record.targetCwd, workflowId: record.id,
        plan: record.plan, investigation: record.investigation,
      });
      record.report = impl.text;

      record.changedFiles = await (this.deps.changedFiles ?? changedFilesFromGit)(record.targetCwd);
      this.save(record, `implement done; changed files: ${record.changedFiles.join(", ") || "(none detected)"}`);

      this.go(record, "testing");
      const verify = this.deps.verify ?? runVerification;
      record.checks = await verify(record.targetCwd, { allowE2e: record.config.allowE2e });
      this.save(record, `checks: ${record.checks.map((c) => `${c.name}=${c.status}`).join(", ")}`);

      this.go(record, "verifying");
      this.save(record, hasFailures(record.checks) ? "verification failures present — surfaced at manual review, not hidden" : "verification complete");

      // Recapture changed files after verification (tests may generate files) and union with the pre-test capture.
      const postVerificationFiles = await (this.deps.changedFiles ?? changedFilesFromGit)(record.targetCwd);
      record.changedFiles = [...new Set([...record.changedFiles, ...postVerificationFiles])];
      this.save(record, `changed files after verification: ${record.changedFiles.join(", ") || "(none detected)"}`);

      record.config.browserVerificationWarranted =
        record.config.browserVerificationEnabled && browserWarranted(record.changedFiles, record.task);
      if (record.config.browserVerificationWarranted) {
        this.go(record, "browser_verification");
        record.browser = await this.deps.browserVerifier.verify(record.targetCwd, record.changedFiles, record.task);
        this.save(record, `browser: ${record.browser.status} — ${record.browser.reason}`);
      } else {
        record.browser = { status: "skipped", reason: record.config.browserVerificationEnabled ? "Not warranted: no UI/frontend change detected." : "Disabled by configuration." };
      }

      this.go(record, "awaiting_manual_review", "STOP: manual review required. PR only via explicit `haqi pr --yes`.");
      return record;
    } catch (err) {
      this.fail(record, err);
    }
  }
}
