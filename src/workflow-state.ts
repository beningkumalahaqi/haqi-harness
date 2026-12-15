import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SPECIALISTS, type SpecialistId } from "./agents.js";
import { PATHS } from "./paths.js";

export type WorkflowState =
  | "idle"
  | "routing"
  | "investigating"
  | "planning"
  | "awaiting_plan_approval"
  | "implementing"
  | "testing"
  | "verifying"
  | "browser_verification"
  | "awaiting_manual_review"
  | "creating_pr"
  | "completed"
  | "failed"
  | "cancelled";

/** Legal transitions. Anything else throws — specialists cannot skip mandatory gates. */
export const TRANSITIONS: Record<WorkflowState, WorkflowState[]> = {
  idle: ["routing", "cancelled"],
  routing: ["investigating", "failed", "cancelled"],
  investigating: ["planning", "awaiting_manual_review", "failed", "cancelled"],
  planning: ["awaiting_plan_approval", "implementing", "awaiting_manual_review", "failed", "cancelled"],
  awaiting_plan_approval: ["implementing", "cancelled", "failed"],
  implementing: ["testing", "verifying", "failed", "cancelled"],
  testing: ["verifying", "browser_verification", "awaiting_manual_review", "failed", "cancelled"],
  verifying: ["browser_verification", "awaiting_manual_review", "failed", "cancelled"],
  browser_verification: ["awaiting_manual_review", "failed", "cancelled"],
  awaiting_manual_review: ["creating_pr", "completed", "cancelled"],
  creating_pr: ["completed", "awaiting_manual_review", "failed"],
  completed: [],
  failed: ["routing"],
  cancelled: ["routing"],
};

export interface WorkflowConfig {
  requirePlanApproval: boolean;
  planApproved: boolean;
  browserVerificationEnabled: boolean;
  browserVerificationWarranted: boolean;
  tddExpected: boolean;
  allowE2e: boolean;
  prAuthorized: boolean;
  mode: "implement" | "plan";
}

export interface CheckResult {
  name: string;
  command: string | null;
  status: "passed" | "failed" | "skipped";
  detail: string;
  exitCode?: number;
}

export interface BrowserResult {
  status: "performed" | "skipped" | "failed";
  reason: string;
  observation?: string;
}

export interface StateHistoryEntry {
  state: WorkflowState;
  at: string;
  note?: string;
}

export interface WorkflowRecord {
  id: string;
  task: string;
  agent: SpecialistId | null;
  routeReason: string;
  ambiguous: boolean;
  state: WorkflowState;
  targetCwd: string;
  config: WorkflowConfig;
  plan?: string;
  investigation?: string;
  report?: string;
  changedFiles: string[];
  /** Dirty files captured at routing, before implementation; reported changedFiles exclude these. */
  changedFilesBaseline?: string[];
  checks: CheckResult[];
  browser?: BrowserResult;
  prUrl?: string;
  error?: string;
  history: StateHistoryEntry[];
  createdAt: string;
  updatedAt: string;
  /** Monotonic save counter, incremented by saveWorkflow on every persist. */
  rev: number;
}

export function newWorkflowId(): string {
  const d = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  return `wf-${d}-${randomUUID().slice(0, 8)}`;
}

/**
 * Create a fresh record. `state`/`history`/`rev` are harness-owned: callers cannot
 * inject a mid-lifecycle state (that would bypass every transition gate), so they
 * are excluded at type level and forced again after the spread at runtime.
 */
export function createRecord(
  init: Partial<Omit<WorkflowRecord, "state" | "history" | "rev">> & Pick<WorkflowRecord, "task" | "targetCwd" | "config">,
): WorkflowRecord {
  const now = new Date().toISOString();
  return {
    id: newWorkflowId(),
    agent: null,
    routeReason: "",
    ambiguous: false,
    checks: [],
    changedFiles: [],
    createdAt: now,
    updatedAt: now,
    ...init,
    state: "idle",
    history: [{ state: "idle", at: now }],
    rev: 0,
  };
}

export function transition(record: WorkflowRecord, next: WorkflowState, note?: string): void {
  const legal = TRANSITIONS[record.state] ?? [];
  if (!legal.includes(next)) {
    throw new Error(`Illegal workflow transition: ${record.state} -> ${next}. Legal: ${legal.join(", ") || "(none)"}`);
  }
  // Config-aware gates: the state table alone must not let a workflow skip mandatory stops.
  if (next === "creating_pr") {
    if (!record.config || record.config.mode !== "implement") {
      throw new Error(
        `Cannot transition to creating_pr: plan-only workflows (mode=plan) must never create a PR; ` +
          `they stop at awaiting_manual_review for review. Current mode: ${record.config?.mode ?? "(missing)"}.`,
      );
    }
    if (!record.report?.trim()) {
      throw new Error(
        "Cannot transition to creating_pr: no implementation report recorded for this workflow; " +
          "PR creation requires a completed implementation (report present) at awaiting_manual_review.",
      );
    }
  }
  if (next === "implementing" && record.config?.requirePlanApproval && !record.config?.planApproved) {
    throw new Error(
      `Cannot transition ${record.state} -> implementing: plan approval is required ` +
        `(requirePlanApproval=true, planApproved=false). Approve the plan before implementing.`,
    );
  }
  if (next === "implementing" && (typeof record.plan !== "string" || !record.plan.trim())) {
    throw new Error(
      `Cannot transition ${record.state} -> implementing: no non-empty plan recorded for this workflow; ` +
        "implementation requires a generated plan (planApproved must belong to the current plan).",
    );
  }
  if (next === "browser_verification" && !record.config?.browserVerificationWarranted) {
    throw new Error(
      `Cannot transition ${record.state} -> browser_verification: browser verification is not warranted ` +
        `for this workflow (config.browserVerificationWarranted=false).`,
    );
  }
  record.state = next;
  record.updatedAt = new Date().toISOString();
  record.history.push({ state: next, at: record.updatedAt, ...(note ? { note } : {}) });
}

const WORKFLOW_LOCK_TIMEOUT_MS = 5_000;
const WORKFLOW_LOCK_STALE_MS = 30_000;

function workflowLockPath(): string {
  return join(PATHS.stateDir, "workflow.lock");
}

function sleepSync(ms: number): void {
  // Lock is held only for one rename write (milliseconds); a short spin is enough.
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* spin */
  }
}

function acquireWorkflowLock(): number {
  mkdirSync(PATHS.stateDir, { recursive: true });
  const lockPath = workflowLockPath();
  const deadline = Date.now() + WORKFLOW_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } catch {
        /* pid note is best-effort */
      }
      return fd;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out after ${WORKFLOW_LOCK_TIMEOUT_MS}ms acquiring workflow lock at ${lockPath}; another writer may be stuck.`);
      }
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > WORKFLOW_LOCK_STALE_MS) {
          rmSync(lockPath, { force: true }); // stale lock from a dead writer: break it
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat: retry immediately
      }
      sleepSync(10);
    }
  }
}

function releaseWorkflowLock(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    /* already closed */
  }
  try {
    rmSync(workflowLockPath(), { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

/**
 * Persist active workflow to state/workflow.json (local JSON; no secrets are stored here).
 * Writes are serialized across processes with an exclusive lockfile (5s timeout,
 * locks older than 30s are broken as stale) around the atomic rename, and `rev`
 * is incremented on every save.
 *
 * Limitation: this only makes each individual write atomic/serialized. A
 * load→modify→save sequence spanning multiple processes can still lose updates
 * (last writer wins); callers needing read-modify-write atomicity must serialize
 * above this layer (WorkflowController's in-process mutex does so per-process).
 */
export function saveWorkflow(record: WorkflowRecord): void {
  mkdirSync(PATHS.stateDir, { recursive: true });
  const fd = acquireWorkflowLock();
  try {
    record.rev = (record.rev ?? 0) + 1;
    // Unique temp name per write so concurrent writers cannot clobber each other's temp file mid-write.
    const tmp = join(PATHS.stateDir, `.workflow.${process.pid}.${randomUUID()}.tmp.json`);
    try {
      writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
      renameSync(tmp, PATHS.workflowState);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  } finally {
    releaseWorkflowLock(fd);
  }
}

const BOOLEAN_CONFIG_FIELDS = [
  "requirePlanApproval",
  "planApproved",
  "browserVerificationEnabled",
  "browserVerificationWarranted",
  "tddExpected",
  "allowE2e",
  "prAuthorized",
] as const;

const OPTIONAL_STRING_FIELDS = ["plan", "investigation", "report", "prUrl", "error"] as const;
const CHECK_STATUSES = ["passed", "failed", "skipped"] as const;
const BROWSER_STATUSES = ["performed", "skipped", "failed"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function corruptWorkflow(detail: string): Error {
  return new Error(`Corrupt workflow state file at ${PATHS.workflowState}: ${detail}`);
}

/**
 * Validate parsed state before trusting it. Returns null ONLY from loadWorkflow when the
 * file is absent; corrupt JSON or an invalid shape throws a clear "Corrupt ..." error so a
 * damaged state file is never silently mistaken for "no workflow".
 */
function validateWorkflowRecord(value: unknown): WorkflowRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw corruptWorkflow("expected a JSON object");
  }
  const record = value as Partial<WorkflowRecord>;
  if (typeof record.id !== "string" || !/^wf-[A-Za-z0-9_-]+$/.test(record.id)) {
    throw corruptWorkflow(`invalid workflow id ${JSON.stringify(record.id)} (expected wf-<id>)`);
  }
  // Object.hasOwn, not `in`: "toString"/"__proto__" are `in` every object via the prototype.
  if (typeof record.state !== "string" || !Object.hasOwn(TRANSITIONS, record.state)) {
    throw corruptWorkflow(`unknown workflow state ${JSON.stringify(record.state)}`);
  }
  if (typeof record.task !== "string" || !record.task.trim()) {
    throw corruptWorkflow("task must be a non-empty string");
  }
  if (record.agent !== null && !(typeof record.agent === "string" && (SPECIALISTS as readonly string[]).includes(record.agent))) {
    throw corruptWorkflow(`agent must be null or a specialist (${SPECIALISTS.join(", ")}), got ${JSON.stringify(record.agent)}`);
  }
  if (typeof record.routeReason !== "string") {
    throw corruptWorkflow("routeReason must be a string");
  }
  if (typeof record.ambiguous !== "boolean") {
    throw corruptWorkflow("ambiguous must be a boolean");
  }
  if (typeof record.targetCwd !== "string" || !record.targetCwd.trim()) {
    throw corruptWorkflow("targetCwd must be a non-empty string");
  }
  if (typeof record.createdAt !== "string" || !record.createdAt.trim()) {
    throw corruptWorkflow("createdAt must be a string");
  }
  if (typeof record.updatedAt !== "string" || !record.updatedAt.trim()) {
    throw corruptWorkflow("updatedAt must be a string");
  }
  if (record.rev === undefined) {
    record.rev = 0; // pre-rev state files: start the counter at 0
  } else if (typeof record.rev !== "number" || !Number.isInteger(record.rev) || record.rev < 0) {
    throw corruptWorkflow(`rev must be a non-negative integer, got ${JSON.stringify(record.rev)}`);
  }
  if (!isStringArray(record.changedFiles)) {
    throw corruptWorkflow("changedFiles must be an array of strings");
  }
  if (record.changedFilesBaseline !== undefined && !isStringArray(record.changedFilesBaseline)) {
    throw corruptWorkflow("changedFilesBaseline must be an array of strings when present");
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    if (record[field] !== undefined && typeof record[field] !== "string") {
      throw corruptWorkflow(`${field} must be a string when present`);
    }
  }
  if (!Array.isArray(record.checks)) {
    throw corruptWorkflow("checks must be an array");
  }
  for (const [index, entry] of record.checks.entries()) {
    if (!isPlainObject(entry)) throw corruptWorkflow(`checks[${index}] must be an object`);
    if (typeof entry.name !== "string") throw corruptWorkflow(`checks[${index}].name must be a string`);
    if (typeof entry.status !== "string" || !(CHECK_STATUSES as readonly string[]).includes(entry.status)) {
      throw corruptWorkflow(`checks[${index}].status must be one of ${CHECK_STATUSES.join(", ")}`);
    }
    if (entry.command !== null && typeof entry.command !== "string") {
      throw corruptWorkflow(`checks[${index}].command must be a string or null`);
    }
    if (typeof entry.detail !== "string") throw corruptWorkflow(`checks[${index}].detail must be a string`);
    if (entry.exitCode !== undefined && typeof entry.exitCode !== "number") {
      throw corruptWorkflow(`checks[${index}].exitCode must be a number when present`);
    }
  }
  if (!Array.isArray(record.history)) {
    throw corruptWorkflow("history must be an array");
  }
  for (const [index, entry] of record.history.entries()) {
    if (!isPlainObject(entry)) throw corruptWorkflow(`history[${index}] must be an object`);
    if (typeof entry.state !== "string" || !Object.hasOwn(TRANSITIONS, entry.state)) {
      throw corruptWorkflow(`history[${index}].state is not a known workflow state`);
    }
    if (typeof entry.at !== "string") throw corruptWorkflow(`history[${index}].at must be a string`);
    if (entry.note !== undefined && typeof entry.note !== "string") {
      throw corruptWorkflow(`history[${index}].note must be a string when present`);
    }
  }
  if (record.browser !== undefined) {
    if (!isPlainObject(record.browser)) throw corruptWorkflow("browser must be an object when present");
    if (typeof record.browser.status !== "string" || !(BROWSER_STATUSES as readonly string[]).includes(record.browser.status)) {
      throw corruptWorkflow(`browser.status must be one of ${BROWSER_STATUSES.join(", ")}`);
    }
    if (typeof record.browser.reason !== "string") throw corruptWorkflow("browser.reason must be a string");
    if (record.browser.observation !== undefined && typeof record.browser.observation !== "string") {
      throw corruptWorkflow("browser.observation must be a string when present");
    }
  }
  if (!record.config || typeof record.config !== "object" || Array.isArray(record.config)) {
    throw corruptWorkflow("config object is missing");
  }
  for (const field of BOOLEAN_CONFIG_FIELDS) {
    if (typeof record.config[field] !== "boolean") {
      throw corruptWorkflow(`config.${field} must be a boolean`);
    }
  }
  if (record.config.mode === undefined) {
    // Backward compat: pre-mode state files were implementation runs.
    record.config.mode = "implement";
  } else if (record.config.mode !== "implement" && record.config.mode !== "plan") {
    throw corruptWorkflow(`config.mode must be "implement" or "plan", got ${JSON.stringify(record.config.mode)}`);
  }
  return record as WorkflowRecord;
}

export function loadWorkflow(): WorkflowRecord | null {
  if (!existsSync(PATHS.workflowState)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(PATHS.workflowState, "utf8"));
  } catch (err) {
    throw corruptWorkflow(`invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  return validateWorkflowRecord(parsed);
}
