import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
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
  /**
   * Whether a git baseline could be captured (target was a git work tree at
   * capture time). When false, changedFiles are reported as captured with no
   * baseline diffing; stays false for the attempt even if `git init` runs later.
   * Undefined on legacy records = diff as before.
   */
  baselineAvailable?: boolean;
  /**
   * Content hashes (sha256 hex of file bytes; "MISSING" when unreadable/absent)
   * for changedFilesBaseline paths, captured alongside the baseline. Lets the
   * final report include pre-dirty files the run modified or deleted.
   */
  changedFilesBaselineHashes?: Record<string, string>;
  /** HEAD sha at verification time (omitted when target is not a git repo). */
  verifiedHeadSha?: string;
  /** Content-aware tree signature (pr.ts treeSignature: diff HEAD + untracked contents) at verification time. */
  verifiedTreeHash?: string;
  /** ISO timestamp when the verification binding above was captured. */
  verifiedAt?: string;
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
/** Write lock with mtime this far in the future is treated as stale (clock skew). */
const WORKFLOW_LOCK_FUTURE_STALE_MS = 30_000;
/** Run lock with mtime this far in the future is treated as stale (clock skew). */
const WORKFLOW_RUNLOCK_FUTURE_STALE_MS = 60_000;
const WORKFLOW_RUNLOCK_POLL_MS = 25;
const WORKFLOW_RUNLOCK_HEARTBEAT_MS = 10_000;
/** Max time outermost release waits for detached re-entrant branches to drain before unlinking. */
const WORKFLOW_RUNLOCK_CLOSE_DRAIN_MS = 30_000;

function workflowLockPath(): string {
  return join(PATHS.stateDir, "workflow.lock");
}

function workflowRunLockPath(): string {
  return join(PATHS.stateDir, "workflow.runlock");
}

function sleepSync(ms: number): void {
  // Lock is held only for one rename write (milliseconds). Atomics.wait sleeps the
  // thread without burning a core the holder process needs to finish its write
  // (it still blocks this thread/event loop — saveWorkflow is a sync API — but
  // the 5s cap here stays well inside the run-lock heartbeat/stale windows).
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return;
  } catch {
    /* fall through to spin */
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* spin */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** First line of a lock file is the holder pid (best-effort; null when absent/unparseable). */
function readLockPid(lockPath: string): number | null {
  try {
    const first = readFileSync(lockPath, "utf8").split("\n")[0]?.trim() ?? "";
    const pid = Number.parseInt(first, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH = no such process; EPERM = exists but not ours. Anything else: assume alive.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** True when line 3 of the lock file parses as a heartbeat timestamp (run lock only). */
function lockHasHeartbeatTimestamp(lockPath: string): boolean {
  try {
    const ts = readFileSync(lockPath, "utf8").split("\n")[2]?.trim() ?? "";
    return ts !== "" && Number.isFinite(Date.parse(ts));
  } catch {
    return false;
  }
}

/**
 * Write lock stale = holder pid dead (any age), mtime older than the stale window,
 * or mtime implausibly in the future (clock skew).
 * Run lock stale = holder pid dead, OR no heartbeat timestamp in content AND mtime
 * older than the stale window, OR future mtime. A run-lock holder whose pid is alive
 * but whose heartbeat went stale (SIGSTOP/laptop sleep) is NEVER broken: the contender
 * keeps waiting until its own timeout (fail-closed) instead of entering concurrently.
 * Returns null when the lock vanished between open and stat (caller retries).
 */
function lockIsStale(lockPath: string, futureStaleMs: number, kind: "write" | "run"): boolean | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return null;
  }
  const pid = readLockPid(lockPath);
  if (pid !== null && !pidIsAlive(pid)) return true;
  const now = Date.now();
  if (mtimeMs - now > futureStaleMs) return true;
  if (kind === "run" && lockHasHeartbeatTimestamp(lockPath)) return false;
  return now - mtimeMs > WORKFLOW_LOCK_STALE_MS;
}

/**
 * Atomically publish a lock file: write full content to a unique temp file in the
 * same directory, then linkSync(temp, lockPath) — atomic create-or-fail (EEXIST),
 * so contenders never observe an empty/partial lock. The returned fd stays open on
 * the lock inode (temp path unlinked) for close-on-release / heartbeat pwrite.
 * Returns null when contended. Hardlink-unavailable filesystems fall back to a
 * direct "wx" create (still atomic create-or-fail, just a brief empty window).
 */
function publishLockFile(lockPath: string, content: string): number | null {
  const tmpPath = `${lockPath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx");
    writeFileSync(fd, content);
    try {
      linkSync(tmpPath, lockPath);
    } catch (linkErr) {
      if ((linkErr as NodeJS.ErrnoException).code !== "EEXIST") {
        closeSync(fd);
        fd = undefined;
        rmSync(tmpPath, { force: true });
        fd = openSync(lockPath, "wx");
        try {
          writeFileSync(fd, content);
        } catch (writeErr) {
          // We created this lockfile (wx succeeded): close + unlink so a
          // failed write cannot orphan an empty lock for the stale window.
          try {
            closeSync(fd);
          } catch {
            /* already closed */
          }
          fd = undefined;
          try {
            rmSync(lockPath, { force: true });
          } catch {
            /* best-effort cleanup; rethrowing the write error below */
          }
          throw writeErr;
        }
        return fd;
      }
      closeSync(fd);
      fd = undefined;
      rmSync(tmpPath, { force: true });
      return null;
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* stale temp is harmless; the lock inode is already published */
    }
    return fd;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
}

function lockFileHasToken(lockPath: string, token: string): boolean {
  try {
    return readFileSync(lockPath, "utf8").split("\n").map((line) => line.trim()).includes(token);
  } catch {
    return false;
  }
}

/** Unlink only when the file still carries our token (never delete a breaker's lock). */
function releaseLockFile(lockPath: string, token: string): void {
  try {
    if (lockFileHasToken(lockPath, token)) rmSync(lockPath, { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

interface AcquiredLock {
  fd: number;
  token: string;
}

function acquireWorkflowLock(): AcquiredLock {
  mkdirSync(PATHS.stateDir, { recursive: true });
  const lockPath = workflowLockPath();
  const token = randomUUID();
  const deadline = Date.now() + WORKFLOW_LOCK_TIMEOUT_MS;
  const timedOut = (): Error =>
    new Error(`Timed out after ${WORKFLOW_LOCK_TIMEOUT_MS}ms acquiring workflow lock at ${lockPath}; another writer may be stuck.`);
  for (;;) {
    const fd = publishLockFile(lockPath, `${process.pid}\n${token}\n`);
    if (fd !== null) return { fd, token };
    const stale = lockIsStale(lockPath, WORKFLOW_LOCK_FUTURE_STALE_MS, "write");
    // Deadline is checked on EVERY contended path (vanished/stale included) so a
    // create/delete churn cycle cannot spin past the timeout forever.
    if (Date.now() >= deadline) throw timedOut();
    if (stale === null) continue; // lock vanished between publish and stat: retry immediately
    if (stale) {
      rmSync(lockPath, { force: true }); // stale lock from a dead writer: break it
      continue;
    }
    sleepSync(10);
  }
}

function releaseWorkflowLock(lock: AcquiredLock): void {
  try {
    closeSync(lock.fd);
  } catch {
    /* already closed */
  }
  releaseLockFile(workflowLockPath(), lock.token);
}

/**
 * Held run-lock state for the current async context (re-entrancy): nested
 * withWorkflowLock calls inheriting this store bump `depth`/`activeCount` and
 * run immediately instead of deadlocking against their own file lock for 5s.
 * Only the outermost acquire publishes the file lock / heartbeat and releases
 * them. Independent async contexts have no store and contend on the file lock
 * as usual. `generation` is bumped when the store closes (and again on
 * release); `closing` rejects NEW nested entries while outermost release
 * drains still-active (possibly detached) nested executions; after
 * `released`, inheriting contexts fall through to the normal acquire path.
 */
interface RunLockStore {
  token: string;
  depth: number;
  generation: number;
  /** Live executions inside the lock: 1 outermost + every re-entrant entry not yet finished. */
  activeCount: number;
  closing: boolean;
  released: boolean;
}

const runLockAls = new AsyncLocalStorage<RunLockStore>();

/**
 * Cross-process run lock: serializes whole workflow operations (start/resume/
 * approve) across processes, unlike saveWorkflow's per-write lock. Re-entrant
 * within one async context (see runLockAls) — e.g. CLI --force wraps
 * archive + controller.start() in a single withWorkflowLock. Published
 * atomically (temp + linkSync; pid + random token + timestamp), polled for up
 * to 5s. Broken as stale ONLY when: holder pid is dead, the lock carries no
 * heartbeat timestamp and its mtime is >30s old, or mtime is >60s in the
 * future. A live pid with a stale heartbeat (SIGSTOP/laptop sleep) is never
 * broken — contenders time out fail-closed instead of entering. The holder
 * rewrites its line-3 timestamp in place (pwrite on the held fd, token-checked
 * first) every 10s so mtime stays fresh while running; the interval stays
 * REF'd for the whole hold and is cleared on release. Release unlinks only
 * when the token still matches, so a stale-broken former holder never deletes
 * the breaker's lock. Outermost release first marks the store closing and
 * waits (bounded) for activeCount to drain to 0, so a detached branch already
 * inside a re-entrant section is never left executing unlocked while a rival
 * enters; nested entries attempted while closing throw instead.
 */
export async function withWorkflowLock<T>(fn: () => Promise<T>): Promise<T> {
  const held = runLockAls.getStore();
  if (held && !held.released) {
    const entryGeneration = held.generation;
    if (held.closing || held.generation !== entryGeneration) {
      throw new Error("workflow lock is closing");
    }
    // Same async context already holds the run lock: re-enter without touching
    // the file lock or heartbeat. Counters are clamped at 0 on decrement so a
    // branch finishing after outermost release began cannot drive them negative.
    held.depth++;
    held.activeCount++;
    try {
      return await fn();
    } finally {
      held.depth = Math.max(0, held.depth - 1);
      held.activeCount = Math.max(0, held.activeCount - 1);
    }
  }
  mkdirSync(PATHS.stateDir, { recursive: true });
  const lockPath = workflowRunLockPath();
  const token = randomUUID();
  const content = `${process.pid}\n${token}\n${new Date().toISOString()}\n`;
  // Byte offset of the timestamp line (ISO strings are fixed-width here).
  const tsOffset = content.indexOf("\n", content.indexOf("\n") + 1) + 1;
  const deadline = Date.now() + WORKFLOW_LOCK_TIMEOUT_MS;
  const timedOut = (): Error => {
    let holder = "holder unknown";
    try {
      const lines = readFileSync(lockPath, "utf8").split("\n");
      const holderPid = Number.parseInt(lines[0]?.trim() ?? "", 10);
      const heartbeatMs = Date.parse(lines[2]?.trim() ?? "");
      const parts: string[] = [];
      if (Number.isInteger(holderPid) && holderPid > 0) parts.push(`holder pid ${holderPid}`);
      if (Number.isFinite(heartbeatMs)) parts.push(`heartbeat age ${Math.max(0, Math.round((Date.now() - heartbeatMs) / 1000))}s`);
      if (parts.length > 0) holder = parts.join(", ");
    } catch {
      /* lock vanished or unreadable; keep the generic holder description */
    }
    return new Error(
      `Timed out after ${WORKFLOW_LOCK_TIMEOUT_MS}ms acquiring workflow run lock at ${lockPath}; ` +
        `another workflow run may be in progress (start/resume/approve are serialized across processes; ${holder}). ` +
        `if the holder is stopped/deadlocked, remove ${lockPath} only after confirming no haqi process is running.`,
    );
  };
  let fd: number | undefined;
  for (;;) {
    const published = publishLockFile(lockPath, content);
    if (published !== null) {
      fd = published;
      break;
    }
    const stale = lockIsStale(lockPath, WORKFLOW_RUNLOCK_FUTURE_STALE_MS, "run");
    // Deadline checked on every contended path (vanished/stale included).
    if (Date.now() >= deadline) throw timedOut();
    if (stale === null) continue; // lock vanished between publish and stat: retry immediately
    if (stale) {
      rmSync(lockPath, { force: true });
      continue;
    }
    await sleep(WORKFLOW_RUNLOCK_POLL_MS);
  }
  const heldFd = fd;
  const heartbeat = setInterval(() => {
    try {
      if (lockFileHasToken(lockPath, token)) {
        writeSync(heldFd, new Date().toISOString(), tsOffset, "ascii");
      }
    } catch {
      /* best-effort; a missed beat only delays freshness, never releases the lock */
    }
  }, WORKFLOW_RUNLOCK_HEARTBEAT_MS);
  const store: RunLockStore = { token, depth: 1, generation: 0, activeCount: 1, closing: false, released: false };
  try {
    return await runLockAls.run(store, fn);
  } finally {
    // Close the store to NEW nested entries, drop the outermost execution's
    // own count, then drain: a detached branch already inside a re-entrant
    // section decrements activeCount when it finishes, and the file stays
    // locked until it does (bounded by the drain deadline). Decrements are
    // clamped, so late-finishing branches cannot drive counters negative.
    store.closing = true;
    store.generation++;
    store.depth = 0;
    store.activeCount = Math.max(0, store.activeCount - 1);
    try {
      const drainDeadline = Date.now() + WORKFLOW_RUNLOCK_CLOSE_DRAIN_MS;
      while (store.activeCount > 0 && Date.now() < drainDeadline) {
        await sleep(WORKFLOW_RUNLOCK_POLL_MS);
      }
    } catch {
      /* best-effort drain; unlink proceeds below */
    }
    store.released = true;
    store.generation++;
    clearInterval(heartbeat);
    try {
      closeSync(heldFd);
    } catch {
      /* already closed */
    }
    releaseLockFile(lockPath, token);
  }
}

/** Disk identity for the rev CAS: {id, rev} of the current file, null when absent. Corrupt JSON throws (never blindly clobbered). */
function readDiskWorkflowIdentity(): { id?: unknown; rev?: unknown } | null {
  let raw: string;
  try {
    raw = readFileSync(PATHS.workflowState, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (err) {
    throw corruptWorkflow(`invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw corruptWorkflow("state file is not a workflow record object");
  }
  const obj = parsed as { id?: unknown; rev?: unknown };
  if (typeof obj.id !== "string" || obj.id.length === 0) {
    // A non-object identity used to fall through to {} and silently bypass
    // the CAS (different-id saves are accepted), clobbering the file.
    throw corruptWorkflow("state file record has no valid string id");
  }
  return obj;
}

/**
 * Persist active workflow to state/workflow.json (local JSON; no secrets are stored here).
 * Writes are serialized across processes with an exclusive lockfile (5s timeout,
 * locks older than 30s are broken as stale) around the atomic rename, and `rev`
 * is incremented on every save.
 *
 * Rev CAS-lite: under the write lock the current disk file is re-read; when it
 * carries the SAME workflow id, its rev must equal record.rev (the rev this copy
 * was loaded at / last saved at). A mismatch means another process saved first —
 * this stale copy throws instead of silently regressing the file (lost update).
 * Sequential saves of one record object stay consistent because saveWorkflow
 * assigns the incremented record.rev only AFTER the write+rename succeeds, so a
 * failed persist never poisons the in-memory copy (it still matches disk).
 * When the disk file is absent or carries a DIFFERENT id (new workflow after
 * an archive), record.rev is accepted as-is.
 * Residual: CAS compares rev only — an external/manual edit that keeps the same
 * rev is not detected; whole-operation atomicity across awaits still comes from
 * withWorkflowLock above this layer (WorkflowController does).
 */
export function saveWorkflow(record: WorkflowRecord): void {
  mkdirSync(PATHS.stateDir, { recursive: true });
  const lock = acquireWorkflowLock();
  try {
    const disk = readDiskWorkflowIdentity();
    const recordRev = record.rev ?? 0;
    const diskRev = typeof disk?.rev === "number" && Number.isInteger(disk.rev) && disk.rev >= 0 ? disk.rev : 0;
    if (disk !== null && disk.id === record.id && diskRev !== recordRev) {
      throw new Error(`stale workflow save: disk rev ${diskRev} != record rev ${recordRev} (id ${record.id}); reload before saving`);
    }
    const nextRev = recordRev + 1;
    // Unique temp name per write so concurrent writers cannot clobber each other's temp file mid-write.
    const tmp = join(PATHS.stateDir, `.workflow.${process.pid}.${randomUUID()}.tmp.json`);
    try {
      writeFileSync(tmp, JSON.stringify({ ...record, rev: nextRev }, null, 2) + "\n");
      renameSync(tmp, PATHS.workflowState);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    // Assign only after the rename succeeded: record.rev must keep matching
    // disk, otherwise a failed write would poison this copy and every later
    // save of it would throw a misleading stale-rev CAS error.
    record.rev = nextRev;
  } finally {
    releaseWorkflowLock(lock);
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
  if (record.agent === null && record.state !== "idle" && record.state !== "routing") {
    throw corruptWorkflow(`agent is null but state is ${record.state} (a specialist must be assigned before leaving routing)`);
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
  if (typeof record.createdAt !== "string" || !record.createdAt.trim() || Number.isNaN(Date.parse(record.createdAt))) {
    throw corruptWorkflow(`createdAt must be a valid date string, got ${JSON.stringify(record.createdAt)}`);
  }
  if (typeof record.updatedAt !== "string" || !record.updatedAt.trim() || Number.isNaN(Date.parse(record.updatedAt))) {
    throw corruptWorkflow(`updatedAt must be a valid date string, got ${JSON.stringify(record.updatedAt)}`);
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
  if (record.baselineAvailable !== undefined && typeof record.baselineAvailable !== "boolean") {
    throw corruptWorkflow("baselineAvailable must be a boolean when present");
  }
  if (record.changedFilesBaselineHashes !== undefined) {
    if (!isPlainObject(record.changedFilesBaselineHashes) || !Object.values(record.changedFilesBaselineHashes).every((v) => typeof v === "string")) {
      throw corruptWorkflow("changedFilesBaselineHashes must be a string->string map when present");
    }
  }
  if (record.verifiedHeadSha !== undefined && typeof record.verifiedHeadSha !== "string") {
    throw corruptWorkflow("verifiedHeadSha must be a string when present");
  }
  if (record.verifiedTreeHash !== undefined && typeof record.verifiedTreeHash !== "string") {
    throw corruptWorkflow("verifiedTreeHash must be a string when present");
  }
  if (record.verifiedAt !== undefined && (typeof record.verifiedAt !== "string" || Number.isNaN(Date.parse(record.verifiedAt)))) {
    throw corruptWorkflow(`verifiedAt must be a valid date string when present, got ${JSON.stringify(record.verifiedAt)}`);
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
    if (typeof entry.name !== "string" || !entry.name.trim()) throw corruptWorkflow(`checks[${index}].name must be a non-empty string`);
    if (typeof entry.status !== "string" || !(CHECK_STATUSES as readonly string[]).includes(entry.status)) {
      throw corruptWorkflow(`checks[${index}].status must be one of ${CHECK_STATUSES.join(", ")}`);
    }
    if (entry.command !== null && typeof entry.command !== "string") {
      throw corruptWorkflow(`checks[${index}].command must be a string or null`);
    }
    if (typeof entry.detail !== "string") throw corruptWorkflow(`checks[${index}].detail must be a string`);
    if (entry.exitCode !== undefined && (typeof entry.exitCode !== "number" || !Number.isInteger(entry.exitCode))) {
      throw corruptWorkflow(`checks[${index}].exitCode must be an integer when present`);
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
    if (typeof entry.at !== "string" || Number.isNaN(Date.parse(entry.at))) {
      throw corruptWorkflow(`history[${index}].at must be a valid date string`);
    }
    if (entry.note !== undefined && typeof entry.note !== "string") {
      throw corruptWorkflow(`history[${index}].note must be a string when present`);
    }
  }
  if (record.history.length === 0) {
    throw corruptWorkflow("history must be non-empty");
  }
  if (record.history[record.history.length - 1]?.state !== record.state) {
    throw corruptWorkflow(`history tail state ${JSON.stringify(record.history[record.history.length - 1]?.state)} does not match record state ${JSON.stringify(record.state)}`);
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
  if (record.config.mode !== "implement" && record.config.mode !== "plan") {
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
