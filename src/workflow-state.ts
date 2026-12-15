import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  record.state = next;
  record.updatedAt = new Date().toISOString();
  record.history.push({ state: next, at: record.updatedAt, ...(note ? { note } : {}) });
}

/** Persist active workflow to state/workflow.json (local JSON; no secrets are stored here). */
export function saveWorkflow(record: WorkflowRecord): void {
  mkdirSync(PATHS.stateDir, { recursive: true });
  const tmp = join(PATHS.stateDir, ".workflow.tmp.json");
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, PATHS.workflowState);
}

export function loadWorkflow(): WorkflowRecord | null {
  if (!existsSync(PATHS.workflowState)) return null;
  try {
    return JSON.parse(readFileSync(PATHS.workflowState, "utf8")) as WorkflowRecord;
  } catch {
    return null;
  }
}

export function clearWorkflow(): void {
  saveWorkflowTerminal();
}

function saveWorkflowTerminal(): void {
  // Keep the last record on disk for `haqi status`/`review`; replaced on next run.
}
