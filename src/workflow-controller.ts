import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, type Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SpecialistId } from "./agents.js";
import { defaultRunConfig, type RunOptions } from "./approvals.js";
import { browserWarranted, changedFilesFromGit, type BrowserVerifier } from "./browser.js";
import type { HarnessLogger } from "./logger.js";
import { treeSignature } from "./pr.js";
import { classifyTask } from "./router.js";
import type { SpecialistRunner } from "./runtime/runner-types.js";
import { hasFailures, runVerification } from "./verification.js";
import {
  createRecord,
  loadWorkflow,
  saveWorkflow,
  transition,
  withWorkflowLock,
  type WorkflowRecord,
} from "./workflow-state.js";

export interface ControllerDeps {
  runner: SpecialistRunner;
  browserVerifier: BrowserVerifier;
  logger: HarnessLogger;
  /** Injectable for tests. */
  verify?: (cwd: string, opts: { allowE2e?: boolean }) => Promise<WorkflowRecord["checks"]>;
  changedFiles?: (cwd: string) => Promise<string[]>;
  /**
   * Injectable git-availability probe for the baseline. Defaults to
   * `git -C <cwd> rev-parse --is-inside-work-tree`. When false, no baseline
   * diffing is applied (baselineAvailable=false persisted). An explicitly
   * provided probe always wins; when only changedFiles is injected (fakes),
   * the capture is trusted as git-backed (available=true).
   */
  isGitRepo?: (cwd: string) => Promise<boolean>;
}

/** Default baseline probe: true only inside a git work tree. */
function defaultIsGitRepo(cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], { timeout: 10_000, maxBuffer: 64 * 1024 }, (err, stdout) =>
      resolve(!err && stdout.trim() === "true"),
    );
  });
}

const HASH_STREAM_LIMIT_BYTES = 512 * 1024 * 1024;
const HASH_PREFIX_BYTES = 64 * 1024 * 1024;
const HASH_DIR_MAX_ENTRIES = 1000;

/** Run a git command in cwd; resolves stdout, or null on any error (never throws). */
function execGit(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : (stdout ?? "")),
    );
  });
}

/**
 * Workflow controller: explicit state machine enforcing gates regardless of agent prompts.
 * Flow: routing -> investigating -> planning -> [awaiting_plan_approval] -> implementing
 *       -> testing -> verifying -> [browser_verification] -> awaiting_manual_review (STOP)
 * PR only via separate explicit `haqi pr --yes` path (see pr.ts).
 */
export class WorkflowController {
  constructor(private deps: ControllerDeps) {}

  /**
   * Serialization for public entry points (outermost → innermost):
   * 1. AsyncLocalStorage re-entry guard (nested public calls from a runner/
   *    verifier callback throw instead of deadlocking behind the run lock).
   * 2. In-process mutex (promise chain) for same-process queueing — acquired
   *    FIRST so queued same-process calls wait here, not on the lock timeout.
   * 3. Cross-process run lock (withWorkflowLock) — whole-operation atomicity.
   * Internal paths call the private *Impl methods directly, never the publics.
   */
  private tail: Promise<void> = Promise.resolve();
  // Mutable store (not a bare boolean): detached async branches created inside
  // an operation inherit this same object; flipping `active` off in the
  // finally below means their late calls after completion are judged by the
  // mutex/run lock normally instead of being falsely rejected as re-entrant.
  private workflowAls = new AsyncLocalStorage<{ active: boolean }>();

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.workflowAls.getStore()?.active) {
      return Promise.reject(new Error("re-entrant workflow call from within a runner/verifier callback is not supported"));
    }
    // Mutex BEFORE the cross-process lock: a same-process concurrent call queues
    // here instead of burning its 5s run-lock timeout behind a minutes-long
    // first operation (the queue is the point of the mutex). The ALS re-entry
    // check above runs at call time; fn itself executes inside als.run once the
    // run lock is held, so nested calls from runner/verifier callbacks (which
    // inherit this async context) are still detected.
    return this.exclusive(() =>
      withWorkflowLock(() => {
        const store = { active: true };
        return this.workflowAls.run(store, async () => {
          try {
            return await fn();
          } finally {
            store.active = false;
          }
        });
      }),
    );
  }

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
    let saveFailure: unknown;
    try {
      if (record.state !== "failed") {
        this.go(record, "failed", message);
      } else {
        this.save(record, message);
      }
    } catch {
      try {
        record.updatedAt = new Date().toISOString();
        record.history.push({ state: record.state, at: record.updatedAt, note: `failed: ${message}` });
        this.save(record, message);
      } catch (second) {
        saveFailure = second; // e.g. write lock unavailable: disk may stay mid-state (acceptable)
      }
    }
    if (saveFailure !== undefined) {
      // Never mask the original cause behind a persist failure (no 15s triple timeout surfacing).
      const saveMessage = saveFailure instanceof Error ? saveFailure.message : String(saveFailure);
      const wrapped = new Error(`${message} (also failed to persist failure state: ${saveMessage})`, { cause: saveFailure });
      throw wrapped;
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
    record.changedFilesBaseline = undefined;
    record.changedFilesBaselineHashes = undefined;
    record.baselineAvailable = undefined;
    record.verifiedHeadSha = undefined;
    record.verifiedTreeHash = undefined;
    record.verifiedAt = undefined;
    record.prUrl = undefined;
  }

  /**
   * Clear stale per-attempt artifacts on mid-flight re-entry. With keepPlan
   * (approved stored plan being reused) plan+investigation survive; everything
   * downstream of planning is cleared. Without it, plan/investigation and the
   * approval are cleared too — a fresh plan must be generated and, when
   * required, approved before implementing.
   */
  private clearArtifacts(record: WorkflowRecord, keepPlan: boolean): void {
    record.report = undefined;
    record.checks = [];
    record.browser = undefined;
    record.changedFiles = [];
    record.verifiedHeadSha = undefined;
    record.verifiedTreeHash = undefined;
    record.verifiedAt = undefined;
    record.prUrl = undefined;
    record.error = undefined;
    record.config.prAuthorized = false;
    record.config.browserVerificationWarranted = false;
    if (!keepPlan) {
      record.plan = undefined;
      record.investigation = undefined;
      record.config.planApproved = false;
    }
  }

  /**
   * Reported changed files vs the routing-time baseline (union of: paths only
   * in the final capture, baseline paths missing from the final capture
   * (deleted/restored), and common paths whose content hash changed since
   * baseline — so pre-dirty files the run edits/deletes are still reported).
   * When baselineAvailable===false (target was not a git repo at capture) the
   * final capture is reported as-is, for this attempt.
   */
  private reportedChangedFiles(record: WorkflowRecord, current: string[], currentHashes?: Record<string, string>): string[] {
    if (record.baselineAvailable === false) return [...current];
    const baseline = record.changedFilesBaseline ?? [];
    const baselineSet = new Set(baseline);
    const baselineHashes = record.changedFilesBaselineHashes;
    const reported: string[] = [];
    const seen = new Set<string>();
    for (const file of current) {
      if (seen.has(file)) continue;
      seen.add(file);
      if (!baselineSet.has(file)) {
        reported.push(file);
      } else if (baselineHashes && currentHashes) {
        const before = baselineHashes[file];
        const after = currentHashes[file];
        if (before !== undefined && after !== undefined && before !== after) reported.push(file);
      }
    }
    const currentSet = new Set(current);
    for (const file of baseline) {
      if (!currentSet.has(file) && !seen.has(file)) {
        seen.add(file);
        reported.push(file);
      }
    }
    return reported;
  }

  private async captureChangedFiles(record: WorkflowRecord): Promise<string[]> {
    return (this.deps.changedFiles ?? changedFilesFromGit)(record.targetCwd);
  }

  /**
   * path -> sha256 hex of content; unreadable/absent paths hash as "MISSING".
   * `git status` paths are relative to the repo TOPLEVEL, not targetCwd, so
   * relative paths resolve against `git rev-parse --show-toplevel` (resolved
   * once per capture; falls back to targetCwd outside a repo) — joining with a
   * subdir targetCwd would double the subdir (src/src/...) and hash MISSING.
   * Files stream through the hash (never read whole into memory); non-regular
   * files (FIFO/device/...) are identified via fstat on a non-blocking handle
   * and hashed from metadata only, never streamed.
   */
  private async hashFiles(cwd: string, paths: string[]): Promise<Record<string, string>> {
    const base = (await execGit(cwd, ["rev-parse", "--show-toplevel"]))?.trim() || cwd;
    const hashes: Record<string, string> = {};
    for (const path of paths) {
      try {
        hashes[path] = await this.hashPath(isAbsolute(path) ? path : join(base, path));
      } catch {
        hashes[path] = "MISSING";
      }
    }
    return hashes;
  }

  private closeQuietly(fd: number): void {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
  }

  /**
   * Open by handle FIRST (O_RDONLY|O_NONBLOCK, plus O_NOFOLLOW where available),
   * then fstat the handle: the file type/size/mtime used below describe the very
   * inode being streamed, so a path swap between stat and open (e.g. to a FIFO
   * or /dev/zero) cannot redirect the hash or hang it — O_NONBLOCK makes opening
   * a FIFO return immediately instead of blocking for a writer. Throws ->
   * caller records MISSING. Ownership of the fd passes to the caller.
   */
  private openAndFstat(fullPath: string): { fd: number; st: Stats } {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(fullPath, flags);
    try {
      return { fd, st: fstatSync(fd, { bigint: false }) };
    } catch (err) {
      this.closeQuietly(fd);
      throw err;
    }
  }

  private nonFileHash(st: { size: number; mtimeMs: number }): string {
    // FIFO/socket/device: opening for reads could block forever or stream
    // unboundedly (e.g. /dev/zero) — metadata is a safe change signal.
    return createHash("sha256").update(`nonfile:${st.size}:${st.mtimeMs}`).digest("hex");
  }

  private async hashPath(fullPath: string): Promise<string> {
    const { fd, st } = this.openAndFstat(fullPath); // throws -> caller records MISSING
    if (st.isDirectory()) {
      this.closeQuietly(fd);
      return this.hashDirectory(fullPath);
    }
    if (!st.isFile()) {
      this.closeQuietly(fd);
      return this.nonFileHash(st);
    }
    return this.streamHashHandle(fd, st);
  }

  /**
   * Open + fstat + stream a path expected to be a regular file (directory
   * entries). A race swap to a non-regular file hashes from fstat metadata
   * instead of streaming whatever now lives at the path.
   */
  private async hashRegularFile(fullPath: string): Promise<string> {
    const { fd, st } = this.openAndFstat(fullPath);
    if (!st.isFile()) {
      this.closeQuietly(fd);
      return this.nonFileHash(st);
    }
    return this.streamHashHandle(fd, st);
  }

  /**
   * Stream-hash from an already-open handle (autoClose transfers fd ownership
   * to the stream). Size/mtime come from the handle's fstat. >512MB at open:
   * hash only the first 64MB plus size+mtime (bounded memory/time). The byte
   * cap is also enforced against growth during streaming (a file that grows
   * past the limit mid-hash still stops at the cap).
   */
  private async streamHashHandle(fd: number, st: { size: number; mtimeMs: number }): Promise<string> {
    const cap = st.size > HASH_STREAM_LIMIT_BYTES ? HASH_PREFIX_BYTES : HASH_STREAM_LIMIT_BYTES;
    let stream: ReturnType<typeof createReadStream>;
    try {
      // fd is provided, so the path argument is ignored by the stream.
      stream = createReadStream("", { fd, autoClose: true });
    } catch (err) {
      this.closeQuietly(fd);
      throw err;
    }
    const hash = createHash("sha256");
    let seen = 0;
    let overflow = false;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (seen + buf.length > cap) {
        overflow = true;
        hash.update(buf.subarray(0, Math.max(0, cap - seen)));
        seen = cap;
        break;
      }
      hash.update(buf);
      seen += buf.length;
    }
    if (st.size > HASH_STREAM_LIMIT_BYTES || overflow) hash.update(`|size:${st.size}|mtime:${st.mtimeMs}`);
    return hash.digest("hex");
  }

  /** Directory path (collapsed untracked dir): sha256 over sorted entries' names+hashes, files only, depth 1, cap 1000. */
  private async hashDirectory(dirPath: string): Promise<string> {
    let names: string[];
    try {
      names = await readdir(dirPath);
    } catch {
      return "MISSING";
    }
    names.sort();
    const entries = names.slice(0, HASH_DIR_MAX_ENTRIES);
    const hash = createHash("sha256");
    for (const name of entries) {
      let entryHash: string;
      try {
        const entryPath = join(dirPath, name);
        const est = await stat(entryPath);
        entryHash = est.isFile() ? await this.hashRegularFile(entryPath) : `nonfile:${est.size}:${est.mtimeMs}`;
      } catch {
        entryHash = "MISSING";
      }
      hash.update(`${name}\0${entryHash}\n`);
    }
    if (names.length > entries.length) hash.update(`truncated:${names.length}\n`);
    return hash.digest("hex");
  }

  /** Latest capture, diffed (hash-aware) against the baseline. No union across captures. */
  private async captureReportedFiles(record: WorkflowRecord): Promise<string[]> {
    const current = await this.captureChangedFiles(record);
    if (record.baselineAvailable === false) return [...current];
    const currentHashes = await this.hashFiles(record.targetCwd, current);
    return this.reportedChangedFiles(record, current, currentHashes);
  }

  private async captureBaselineAvailable(cwd: string): Promise<boolean> {
    if (this.deps.isGitRepo) return this.deps.isGitRepo(cwd);
    if (this.deps.changedFiles) return true; // injected capture (tests/fakes) is trusted git-backed
    return defaultIsGitRepo(cwd);
  }

  /**
   * Single capture point for the verified tree hash: pr.ts `treeSignature`
   * (content-aware: `git diff HEAD --binary` + untracked contents; sha256("")
   * when clean). Falls back to sha256("") when the tree cannot be enumerated.
   * Never throws. Swap the formula HERE only — must stay identical to pr.ts.
   */
  private async computeVerifiedTreeHash(cwd: string): Promise<string> {
    const treeHash = await treeSignature(cwd).catch(() => null);
    return treeHash ?? createHash("sha256").update("").digest("hex");
  }

  /**
   * Verification binding captured after verification completes: HEAD sha
   * (omitted outside a repo) and content-aware tree hash via
   * computeVerifiedTreeHash(). Never throws.
   */
  private async captureVerificationBinding(record: WorkflowRecord): Promise<{
    verifiedHeadSha?: string;
    verifiedTreeHash: string;
    verifiedAt: string;
  }> {
    const cwd = record.targetCwd;
    const head = (await execGit(cwd, ["rev-parse", "HEAD"]))?.trim();
    return {
      ...(head ? { verifiedHeadSha: head } : {}),
      verifiedTreeHash: await this.computeVerifiedTreeHash(cwd),
      verifiedAt: new Date().toISOString(),
    };
  }

  async start(task: string, opts: RunOptions): Promise<WorkflowRecord> {
    return this.runExclusive(() => this.startImpl(task, opts));
  }

  private async startImpl(task: string, opts: RunOptions): Promise<WorkflowRecord> {
    // Re-run protection: never silently overwrite a live workflow. Only terminal
    // records (completed/failed/cancelled) may be replaced by a fresh start;
    // corrupt files throw from loadWorkflow and surface as-is.
    const existing = loadWorkflow();
    if (existing && existing.state !== "completed" && existing.state !== "failed" && existing.state !== "cancelled") {
      throw new Error(
        `Cannot start a new workflow: existing workflow ${existing.id} is ${existing.state}; ` +
          "resume it with `haqi resume`, or let it finish/be cancelled first (a --force overwrite may come later).",
      );
    }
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

  async resume(opts: { approvePlan?: boolean; reverify?: boolean } = {}): Promise<WorkflowRecord> {
    return this.runExclusive(() => this.resumeImpl(opts));
  }

  /**
   * Resume the persisted workflow.
   * - awaiting_plan_approval + approvePlan -> continue implementing with stored plan
   * - awaiting_plan_approval without approval -> stays paused (throws with instructions)
   * - awaiting_plan_approval with a blank stored plan -> reset and replan (then pause again if approval is required)
   * - awaiting_manual_review + reverify -> re-run checks/browser in place, stay at the review gate
   * - awaiting_manual_review / completed -> nothing to resume; create PR via `haqi pr`, or start fresh
   * - creating_pr (interrupted) -> back to awaiting_manual_review so the user can re-run `haqi pr`
   * - failed / cancelled -> clear stale artifacts/authorizations, restart from routing
   * - idle -> fresh routing, then the full flow
   * - routing -> straight to investigating (routing->routing is illegal)
   * - other mid-flight states -> clear stale artifacts, re-enter via failed -> routing;
   *   a stored approved plan is reused when present
   */
  private async resumeImpl(opts: { approvePlan?: boolean; reverify?: boolean } = {}): Promise<WorkflowRecord> {
    const record = loadWorkflow();
    if (!record) throw new Error("No persisted workflow to resume (state/workflow.json missing). Start with `haqi run`.");
    // PR authorization is ephemeral and never carried by resume: clear (and persist)
    // any stale flag left by an interrupted `haqi pr --yes` before doing anything else.
    // resume() never proceeds to PR creation itself.
    if (record.config.prAuthorized) {
      record.config.prAuthorized = false;
      this.save(record, "cleared stale PR authorization on resume");
    }
    if (record.state === "awaiting_plan_approval") {
      if (!record.plan?.trim()) {
        // Dead-end guard: a blank stored plan can neither be approved nor implemented.
        // Reset and replan; runFromInvestigating pauses at awaiting_plan_approval
        // again when approval is required (approval never applies to a plan that
        // did not exist when the user approved).
        this.resetForRestart(record);
        this.go(record, "failed", "stored plan missing/blank; replanning on resume");
        this.go(record, "routing", "resume after missing plan");
        return this.runFromInvestigating(record);
      }
      if (!opts.approvePlan) {
        throw new Error("Plan approval required: re-run with `haqi resume --approve-plan` to approve, or `haqi status` to view the plan.");
      }
      return this.approvePlanImpl(record);
    }
    if (record.state === "awaiting_manual_review") {
      if (opts.reverify) return this.reverify(record);
      return record; // paused at the review gate by design
    }
    if (record.state === "completed") {
      return record; // terminal: nothing to resume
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
    if (record.state === "routing") {
      // Interrupted after the routing save but before investigating: routing ->
      // investigating is legal, routing -> routing is not. Go straight in
      // (clearing stale downstream artifacts unless reusing an approved plan).
      this.clearArtifacts(record, reusePlan);
      return this.runFromInvestigating(record, { reusePlan });
    }
    // Mid-flight state after interruption: clear stale artifacts, then re-enter
    // via the only generic legal path (failed -> routing) and pass through
    // investigating/planning before implementing.
    this.clearArtifacts(record, reusePlan);
    this.go(record, "failed", "interrupted mid-flight; resuming");
    this.go(record, "routing", "resume interrupted workflow");
    return this.runFromInvestigating(record, { reusePlan });
  }

  async approvePlanAndContinue(record: WorkflowRecord): Promise<WorkflowRecord> {
    return this.runExclusive(async () => {
      // Fresh-if-available: a caller-held snapshot may be stale; when a persisted
      // workflow with the same id exists, guards+flow run on the fresh record.
      // A persisted DIFFERENT id means a newer workflow superseded this snapshot:
      // refuse instead of letting the CAS-exempt different-id save overwrite it.
      // No persisted file at all keeps the caller-record fallback.
      const persisted = loadWorkflow();
      if (persisted && persisted.id !== record.id) {
        throw new Error(
          `Cannot approve plan: persisted workflow ${persisted.id} does not match the supplied record ${record.id}; ` +
            "the supplied snapshot is stale (a newer workflow superseded it) — reload before approving.",
        );
      }
      const target = persisted ?? record;
      return this.approvePlanImpl(target);
    });
  }

  private async approvePlanImpl(record: WorkflowRecord): Promise<WorkflowRecord> {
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

  /**
   * Re-verify in place at awaiting_manual_review: re-run checks, recapture
   * changed files (baseline-aware), recompute browser warrant and re-run the
   * browser verifier when warranted. No state transition — the workflow stays
   * at the review gate. Compute-then-commit: a throwing verify/capture leaves
   * the prior generation intact (fail() records the error/history and rethrows
   * while staying put); a throwing browser verifier commits as browser=failed.
   */
  private async reverify(record: WorkflowRecord): Promise<WorkflowRecord> {
    try {
      // Compute-then-commit: everything is built into locals first; the record
      // (and disk) are updated in a single save only after all steps succeed.
      // A throwing browser verifier becomes a failed browser result, not a
      // half-updated record. A throwing verify/capture leaves the old record
      // generation intact (fail() only records the error).
      const verify = this.deps.verify ?? runVerification;
      const newChecks = await verify(record.targetCwd, { allowE2e: record.config.allowE2e });
      const newChangedFiles = await this.captureReportedFiles(record);
      const newWarranted = record.config.browserVerificationEnabled && browserWarranted(newChangedFiles, record.task);
      let newBrowser: WorkflowRecord["browser"];
      if (newWarranted) {
        try {
          newBrowser = await this.deps.browserVerifier.verify(record.targetCwd, newChangedFiles, record.task);
        } catch (err) {
          newBrowser = { status: "failed", reason: `browser verification threw: ${err instanceof Error ? err.message : String(err)}` };
        }
      } else {
        newBrowser = { status: "skipped", reason: record.config.browserVerificationEnabled ? "Not warranted: no UI/frontend change detected." : "Disabled by configuration." };
      }
      const binding = await this.captureVerificationBinding(record);

      record.checks = newChecks;
      record.changedFiles = newChangedFiles;
      record.config.browserVerificationWarranted = newWarranted;
      record.browser = newBrowser;
      record.verifiedHeadSha = binding.verifiedHeadSha;
      record.verifiedTreeHash = binding.verifiedTreeHash;
      record.verifiedAt = binding.verifiedAt;
      record.error = undefined;
      this.save(
        record,
        `reverification: checks ${newChecks.map((c) => `${c.name}=${c.status}`).join(", ")}; ` +
          `changed files: ${newChangedFiles.join(", ") || "(none detected)"}; browser: ${newBrowser.status} — ${newBrowser.reason}`,
      );
      return record;
    } catch (err) {
      this.fail(record, err);
    }
  }

  private async runFromInvestigating(record: WorkflowRecord, opts: { reusePlan?: boolean } = {}): Promise<WorkflowRecord> {
    const agent = record.agent as SpecialistId;
    try {
      if (!agent) throw new Error(`workflow record has no specialist assigned (state ${record.state})`);
      // A fresh (re)plan must never inherit approval granted to an earlier/no plan:
      // only the reuse path (approved + non-empty stored plan) keeps planApproved.
      const reusePlan = Boolean(opts.reusePlan && record.plan?.trim());
      if (!reusePlan) record.config.planApproved = false;
      this.go(record, "investigating", reusePlan ? "resuming with the existing approved plan" : undefined);
      if (record.changedFilesBaseline === undefined) {
        // Baseline = dirty files present before this workflow implements anything,
        // plus per-path content hashes. Captured once (cleared only by
        // resetForRestart) so mid-flight re-entry keeps the original baseline.
        // When the target is not a git repo, baselineAvailable=false is persisted
        // and later captures are reported as-is (stays false for this attempt
        // even if `git init` happens later).
        const available = await this.captureBaselineAvailable(record.targetCwd);
        record.baselineAvailable = available;
        const baseline = await this.captureChangedFiles(record);
        record.changedFilesBaseline = [...baseline];
        record.changedFilesBaselineHashes = available ? await this.hashFiles(record.targetCwd, baseline) : undefined;
        record.changedFiles = [];
        this.save(record, `baseline changed files captured (${baseline.length}, available=${available})`);
      }
      if (reusePlan) {
        // Skip investigate + plan runner calls; still pass through planning legally before implementing.
        this.go(record, "planning", "reusing existing plan on resume");
      } else {
        const inv = await this.deps.runner.run({ agentId: agent, phase: "investigate", task: record.task, targetCwd: record.targetCwd, workflowId: record.id });
        record.investigation = inv.text;
        this.save(record, `investigation done (${inv.skillsLoaded.length} skills loaded)`);

        // Reassert: the plan about to be generated is new, so no prior approval applies to it.
        record.config.planApproved = false;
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
    try {
      if (!record.agent) {
        throw new Error(`workflow record has no specialist assigned (state ${record.state})`);
      }
      const agent: SpecialistId = record.agent;
      if (record.config.mode !== "implement") {
        throw new Error("Cannot implement: mode=plan workflows never implement; they stop at awaiting_manual_review for review.");
      }
      const impl = await this.deps.runner.run({
        agentId: agent, phase: "implement", task: record.task, targetCwd: record.targetCwd, workflowId: record.id,
        plan: record.plan, investigation: record.investigation,
      });
      record.report = impl.text;

      record.changedFiles = await this.captureReportedFiles(record);
      this.save(record, `implement done; changed files: ${record.changedFiles.join(", ") || "(none detected)"}`);

      this.go(record, "testing");
      const verify = this.deps.verify ?? runVerification;
      record.checks = await verify(record.targetCwd, { allowE2e: record.config.allowE2e });
      this.save(record, `checks: ${record.checks.map((c) => `${c.name}=${c.status}`).join(", ")}`);

      this.go(record, "verifying");
      this.save(record, hasFailures(record.checks) ? "verification failures present — surfaced at manual review, not hidden" : "verification complete");

      // Final capture only (no union across captures): files changed by the run
      // but restored during verification drop out of the final report.
      record.changedFiles = await this.captureReportedFiles(record);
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

      // Verification binding, captured last so it reflects the post-verification
      // tree; persisted atomically with the checks already recorded above.
      const binding = await this.captureVerificationBinding(record);
      record.verifiedHeadSha = binding.verifiedHeadSha;
      record.verifiedTreeHash = binding.verifiedTreeHash;
      record.verifiedAt = binding.verifiedAt;

      this.go(record, "awaiting_manual_review", "STOP: manual review required. PR only via explicit `haqi pr --yes`.");
      return record;
    } catch (err) {
      this.fail(record, err);
    }
  }
}
