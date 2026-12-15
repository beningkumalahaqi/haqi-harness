import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpecialistId } from "./agents.js";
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
  checks: CheckResult[];
  browser?: BrowserResult;
  prUrl?: string;
  error?: string;
  history: StateHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export function newWorkflowId(): string {
  const d = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  return `wf-${d}-${Math.random().toString(36).slice(2, 8)}`;
}

export function createRecord(init: Partial<WorkflowRecord> & Pick<WorkflowRecord, "task" | "targetCwd" | "config">): WorkflowRecord {
  const now = new Date().toISOString();
  return {
    id: newWorkflowId(),
    agent: null,
    routeReason: "",
    ambiguous: false,
    state: "idle",
    history: [{ state: "idle", at: now }],
    checks: [],
    changedFiles: [],
    createdAt: now,
    updatedAt: now,
    ...init,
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

/** Persist active workflow to state/workflow.json (local JSON; no secrets are stored here). */
export function saveWorkflow(record: WorkflowRecord): void {
  mkdirSync(PATHS.stateDir, { recursive: true });
  // Unique temp name per write so concurrent writers cannot clobber each other's temp file mid-write.
  const tmp = join(PATHS.stateDir, `.workflow.${process.pid}.${randomUUID()}.tmp.json`);
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
    renameSync(tmp, PATHS.workflowState);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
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
  if (typeof record.state !== "string" || !(record.state in TRANSITIONS)) {
    throw corruptWorkflow(`unknown workflow state ${JSON.stringify(record.state)}`);
  }
  if (typeof record.targetCwd !== "string") {
    throw corruptWorkflow("targetCwd must be a string");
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
