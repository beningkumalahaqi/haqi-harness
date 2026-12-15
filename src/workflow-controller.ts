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
    this.save(record);
    return this.runFromInvestigating(record);
  }

  /** Plan-only run: stops at awaiting_manual_review with mode=plan (no implementation). */
  async planOnly(task: string, opts: RunOptions): Promise<WorkflowRecord> {
    return this.start(task, { ...opts, mode: "plan", requirePlanApproval: false });
  }

  /**
   * Resume the persisted workflow.
   * - awaiting_plan_approval + approvePlan -> continue implementing with stored plan
   * - awaiting_plan_approval without approval -> stays paused (returned as-is)
   * - awaiting_manual_review -> nothing to resume; create PR via `haqi pr`, or start fresh
   */
  async resume(opts: { approvePlan?: boolean } = {}): Promise<WorkflowRecord> {
    const record = loadWorkflow();
    if (!record) throw new Error("No persisted workflow to resume (state/workflow.json missing). Start with `haqi run`.");
    if (record.state === "awaiting_plan_approval") {
      if (!opts.approvePlan) {
        throw new Error("Plan approval required: re-run with `haqi resume --approve-plan` to approve, or `haqi status` to view the plan.");
      }
      record.config.planApproved = true;
      this.go(record, "implementing", "plan approved by user");
      return this.implementAndFinish(record);
    }
    if (record.state === "awaiting_manual_review" || record.state === "completed") {
      return record; // paused at the review gate by design
    }
    if (record.state === "failed" || record.state === "cancelled") {
      // Restart the same task from routing (new history entries on same record).
      this.go(record, "routing", "resume after failure/cancel");
      return this.runFromInvestigating(record);
    }
    // Mid-flight state after interruption: re-enter at implementing if a plan exists, else investigating.
    // adjusting via legal path: go to failed then routing is the only generic re-entry.
    this.go(record, "failed", "interrupted mid-flight; resuming");
    this.go(record, "routing", "resume interrupted workflow");
    return this.runFromInvestigating(record);
  }

  async approvePlanAndContinue(record: WorkflowRecord): Promise<WorkflowRecord> {
    record.config.planApproved = true;
    this.go(record, "implementing", "plan approved");
    return this.implementAndFinish(record);
  }

  private async runFromInvestigating(record: WorkflowRecord): Promise<WorkflowRecord> {
    const agent = record.agent as SpecialistId;
    try {
      this.go(record, "investigating");
      const inv = await this.deps.runner.run({ agentId: agent, phase: "investigate", task: record.task, targetCwd: record.targetCwd, workflowId: record.id });
      record.investigation = inv.text;
      this.save(record, `investigation done (${inv.skillsLoaded.length} skills loaded)`);

      this.go(record, "planning");
      const plan = await this.deps.runner.run({
        agentId: agent, phase: "plan", task: record.task, targetCwd: record.targetCwd, workflowId: record.id, investigation: inv.text,
      });
      record.plan = plan.text;
      this.save(record, `plan done (${plan.skillsLoaded.length} skills loaded)`);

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
      record.error = err instanceof Error ? err.message : String(err);
      if (record.state !== "failed") {
        try { this.go(record, "failed", record.error); } catch { record.state = "failed"; this.save(record, record.error); }
      }
      throw err;
    }
  }

  private async implementAndFinish(record: WorkflowRecord): Promise<WorkflowRecord> {
    const agent = record.agent as SpecialistId;
    try {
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
      record.error = err instanceof Error ? err.message : String(err);
      try { this.go(record, "failed", record.error); } catch { record.state = "failed"; this.save(record, record.error); }
      throw err;
    }
  }
}
