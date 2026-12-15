#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { constants as OS_CONSTANTS } from "node:os";
import { createInterface } from "node:readline";
import { dirname, join, resolve } from "node:path";
import { AGENTS, SPECIALISTS, type AgentId, type SpecialistId } from "./agents.js";
import { agentBrowserVerifier, noBrowserVerifier } from "./browser.js";
import { HarnessLogger } from "./logger.js";
import { agentsSummary, formatReview, skillsSummary } from "./orchestrator.js";
import { ensureDirs, loadDotEnv, PATHS, resolveTargetCwd } from "./paths.js";
import { createPr, previewPr } from "./pr.js";
import { MockRunner } from "./runtime/mock-runner.js";
import { PiSdkRunner } from "./runtime/pi-runtime.js";
import type { SpecialistRunner } from "./runtime/runner-types.js";
import { loadAgentSkills } from "./skills.js";
import { discoverChecks } from "./verification.js";
import { WorkflowController } from "./workflow-controller.js";
import { loadWorkflow, saveWorkflow, transition, withWorkflowLock, type WorkflowRecord } from "./workflow-state.js";

interface Flags {
  positional: string[];
  agent?: SpecialistId;
  cwd?: string;
  model?: string;
  mock: boolean;
  /** Tri-state, last flag wins: true = --approve-plan, false = --no-approve-plan, undefined = unspecified. */
  approvePlan?: boolean;
  noApprovePlan: boolean;
  browser?: boolean;
  allowE2e: boolean;
  yes: boolean;
  dryRun: boolean;
  reverify: boolean;
  force: boolean;
  // Explicit-presence markers (value alone cannot distinguish `--x=false` from absent).
  agentSeen?: boolean;
  cwdSeen?: boolean;
  modelSeen?: boolean;
  browserSeen?: boolean;
  allowE2eSeen?: boolean;
  yesSeen?: boolean;
  dryRunSeen?: boolean;
  forceSeen?: boolean;
}

/** CLI usage error: reported cleanly and exits 2 (vs 1 for runtime failures). */
class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** Validate an --agent string against the allowed set BEFORE casting it to an id type. */
function validatedAgent(raw: string, allowed: readonly string[]): string {
  if (!raw) throw new UsageError(`--agent requires a value (one of: ${allowed.join(", ")})`);
  if (!allowed.includes(raw)) throw new UsageError(`--agent must be one of: ${allowed.join(", ")} (got "${raw}")`);
  return raw;
}

function parseSpecialist(raw: string): SpecialistId {
  return validatedAgent(raw, SPECIALISTS) as SpecialistId;
}

function parseAgentId(raw: string): AgentId {
  return validatedAgent(raw, Object.keys(AGENTS)) as AgentId;
}

/**
 * Value for `--flag value`: must exist, be non-empty, and must not look like
 * another flag (so `--cwd --mock x` errors instead of consuming --mock as cwd).
 * Use the `--flag=value` form for values that genuinely start with `-`.
 */
function valueAfter(args: string[], i: number, flag: string): string {
  const v = args[i + 1];
  if (v === undefined || v === "") throw new UsageError(`${flag} requires a value. Usage: ${flag} <value> or ${flag}=<value>`);
  if (v.length > 1 && v.startsWith("-")) {
    throw new UsageError(`${flag} requires a value; "${v}" looks like a flag. Use ${flag}=${v} if that is really the value.`);
  }
  return v;
}

/** Value for `--flag=value`: must be non-empty. */
function inlineValue(arg: string, prefix: string, flag: string): string {
  const v = arg.slice(prefix.length);
  if (!v) throw new UsageError(`${flag} requires a value. Usage: ${flag} <value> or ${flag}=<value>`);
  return v;
}

/** Boolean value for `--flag=true|false` (also 1/0); anything else is a usage error with a hint. */
function boolFlagValue(arg: string, flag: string): boolean {
  const raw = arg.slice(flag.length + 1);
  const v = raw.toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new UsageError(`${flag} expects =true or =false (got "${raw}"). Example: ${flag}=true`);
}

function assertNoPositionals(command: string, flags: Flags, usage?: string): void {
  if (flags.positional.length) {
    throw new UsageError(`${usage ?? `Usage: haqi ${command}`} (unexpected argument(s): ${flags.positional.join(" ")})`);
  }
}

function parseFlags(args: string[]): Flags {
  const f: Flags = { positional: [], mock: false, noApprovePlan: false, allowE2e: false, yes: false, dryRun: false, reverify: false, force: false };
  let afterSeparator = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (afterSeparator) {
      f.positional.push(a);
      continue;
    }
    if (a === "--") {
      afterSeparator = true;
      continue;
    }
    if (a === "--agent") { f.agent = parseSpecialist(valueAfter(args, i, a)); f.agentSeen = true; i++; }
    else if (a.startsWith("--agent=")) { f.agent = parseSpecialist(a.slice(8)); f.agentSeen = true; }
    else if (a === "--cwd") { f.cwd = valueAfter(args, i, a); f.cwdSeen = true; i++; }
    else if (a.startsWith("--cwd=")) { f.cwd = inlineValue(a, "--cwd=", "--cwd"); f.cwdSeen = true; }
    else if (a === "--model") { f.model = valueAfter(args, i, a); f.modelSeen = true; i++; }
    else if (a.startsWith("--model=")) { f.model = inlineValue(a, "--model=", "--model"); f.modelSeen = true; }
    else if (a === "--mock") f.mock = true;
    else if (a.startsWith("--mock=")) f.mock = boolFlagValue(a, "--mock");
    // --approve-plan / --no-approve-plan: single tri-state field, last flag on the line wins.
    else if (a === "--approve-plan") { f.approvePlan = true; f.noApprovePlan = false; }
    else if (a.startsWith("--approve-plan=")) { f.approvePlan = boolFlagValue(a, "--approve-plan"); f.noApprovePlan = !f.approvePlan; }
    else if (a === "--no-approve-plan") { f.approvePlan = false; f.noApprovePlan = true; }
    else if (a.startsWith("--no-approve-plan=")) { f.noApprovePlan = boolFlagValue(a, "--no-approve-plan"); f.approvePlan = !f.noApprovePlan; }
    else if (a === "--browser") { f.browser = true; f.browserSeen = true; }
    else if (a.startsWith("--browser=")) { f.browser = boolFlagValue(a, "--browser"); f.browserSeen = true; }
    else if (a === "--no-browser") { f.browser = false; f.browserSeen = true; }
    else if (a.startsWith("--no-browser=")) { f.browser = !boolFlagValue(a, "--no-browser"); f.browserSeen = true; }
    else if (a === "--allow-e2e") { f.allowE2e = true; f.allowE2eSeen = true; }
    else if (a.startsWith("--allow-e2e=")) { f.allowE2e = boolFlagValue(a, "--allow-e2e"); f.allowE2eSeen = true; }
    else if (a === "--yes" || a === "-y") { f.yes = true; f.yesSeen = true; }
    else if (a.startsWith("--yes=")) { f.yes = boolFlagValue(a, "--yes"); f.yesSeen = true; }
    else if (a === "--dry-run") { f.dryRun = true; f.dryRunSeen = true; }
    else if (a.startsWith("--dry-run=")) { f.dryRun = boolFlagValue(a, "--dry-run"); f.dryRunSeen = true; }
    else if (a === "--reverify") f.reverify = true;
    else if (a.startsWith("--reverify=")) f.reverify = boolFlagValue(a, "--reverify");
    else if (a === "--force") { f.force = true; f.forceSeen = true; }
    else if (a.startsWith("--force=")) { f.force = boolFlagValue(a, "--force"); f.forceSeen = true; }
    else if (a.length > 1 && a.startsWith("-")) throw new UsageError(`Unknown flag: ${a} (boolean flags accept =true/=false; for a task starting with -, use -- <task>)`);
    else f.positional.push(a);
  }
  return f;
}

function makeLogger(): HarnessLogger {
  return new HarnessLogger((e) => {
    if (process.env.HAQI_QUIET !== "1") console.error(`  [${e.state ?? e.event}]`);
  });
}

function makeController(flags: Flags): WorkflowController {
  const useMock = flags.mock || process.env.HAQI_MOCK === "1" || process.env.HAQI_RUNTIME === "mock";
  const runner: SpecialistRunner = useMock
    ? new MockRunner()
    : new PiSdkRunner({ model: flags.model ?? process.env.HAQI_MODEL, thinking: process.env.HAQI_THINKING });
  return new WorkflowController({
    runner,
    browserVerifier: flags.browser === false ? noBrowserVerifier : agentBrowserVerifier,
    logger: makeLogger(),
  });
}

function runOptions(flags: Flags, mode: "implement" | "plan" = "implement") {
  return {
    agent: flags.agent,
    targetCwd: resolveTargetCwd(flags.cwd ? resolve(flags.cwd) : undefined),
    requirePlanApproval: flags.approvePlan,
    browserEnabled: flags.browser,
    allowE2e: flags.allowE2e,
    mode,
  };
}

function printRecord(record: WorkflowRecord | null): void {
  console.log(formatReview(record));
}

/** Failed verification at the manual-review gate: any failed check, or browser verification failed. */
function hasFailedVerification(record: WorkflowRecord): boolean {
  return record.state === "awaiting_manual_review"
    && (record.checks.some((c) => c.status === "failed") || record.browser?.status === "failed");
}

const TERMINAL_STATES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Mid-flight states a SIGINT/SIGTERM may mark failed; paused states (awaiting_plan_approval /
 *  awaiting_manual_review) and idle are left resumable as-is. */
const MID_FLIGHT_STATES: ReadonlySet<string> = new Set([
  "routing", "investigating", "planning", "implementing",
  "testing", "verifying", "browser_verification", "creating_pr",
]);
let workflowSignalHandlersInstalled = false;
let workflowSignalHandling = false;

/**
 * Best-effort graceful interruption for run/plan/resume/start: mark a mid-flight
 * workflow failed (legal transition preferred, direct state+save fallback), then
 * exit 128+signo. Limitations: we exit directly, so withWorkflowLock's finally
 * never runs — the runlock file remains, but its dead-pid stale-break recovers
 * the next run instantly. Verification grandchildren (npm test children) are NOT
 * killed: cli.ts cannot reach them portably; they run to completion unattended.
 * A terminal Ctrl-C still signals the whole foreground process group.
 */
function installWorkflowSignalHandlers(): void {
  if (workflowSignalHandlersInstalled) return;
  workflowSignalHandlersInstalled = true;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (workflowSignalHandling) return; // run once, even if a second signal lands mid-cleanup
    workflowSignalHandling = true;
    const signo = (OS_CONSTANTS.signals as Record<string, number>)[sig];
    try {
      const record = loadWorkflow();
      if (record && MID_FLIGHT_STATES.has(record.state)) {
        const note = `interrupted by ${sig}`;
        record.error = note;
        try {
          transition(record, "failed", note);
        } catch {
          record.state = "failed";
          record.updatedAt = new Date().toISOString();
          record.history.push({ state: record.state, at: record.updatedAt, note });
        }
        saveWorkflow(record);
      }
    } catch { /* best-effort: still exit with the conventional signal code */ }
    process.exit(signo ? 128 + signo : 1);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
}

/** First non-existing variant of `path`: itself, else `-2`, `-3`, … inserted before a trailing `.json`. */
function uniqueArchivePath(path: string): string {
  if (!existsSync(path)) return path;
  const stem = path.endsWith(".json") ? path.slice(0, -".json".length) : path;
  const suffix = path.endsWith(".json") ? ".json" : "";
  for (let n = 2; ; n++) {
    const candidate = `${stem}-${n}${suffix}`;
    if (!existsSync(candidate)) return candidate;
  }
}

/**
 * `--force` pre-step: archive a non-terminal persisted workflow so a fresh run can start.
 * A corrupt state file (loadWorkflow throws) is moved aside too — recovering from
 * corruption is precisely what --force is for. Returns the archive path.
 */
function archiveExistingWorkflow(): string | null {
  let existing: WorkflowRecord | null;
  try {
    existing = loadWorkflow();
  } catch (err) {
    if (!existsSync(PATHS.workflowState)) throw err;
    const ts = new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
    const archivePath = uniqueArchivePath(join(PATHS.stateDir, `workflow-${ts}.corrupt.json`));
    renameSync(PATHS.workflowState, archivePath);
    console.log(`--force: archived corrupt workflow state (${err instanceof Error ? err.message : String(err)}) to ${archivePath}`);
    return archivePath;
  }
  if (!existing || TERMINAL_STATES.has(existing.state)) return null;
  const archivePath = uniqueArchivePath(join(PATHS.stateDir, `workflow-${existing.id}.archived.json`));
  renameSync(PATHS.workflowState, archivePath);
  console.log(`--force: archived existing workflow ${existing.id} (${existing.state}) to ${archivePath}`);
  return archivePath;
}

/**
 * Archive under the cross-process run lock so the load+rename is serialized against
 * other haqi processes' starts. `withWorkflowLock` is re-entrant within the holding
 * async context (ALS depth counter in workflow-state), so the --force callers wrap
 * archive + controller.start()/planOnly() in a single outer withWorkflowLock: the
 * archive and the controller's internal lock acquisition are atomic w.r.t. other
 * processes, and the inner acquire re-enters instantly instead of deadlocking.
 */
async function archiveExistingWorkflowLocked(): Promise<string | null> {
  return withWorkflowLock(async () => archiveExistingWorkflow());
}

/** Nearest ancestor (within the git root) containing package.json, else null. */
function packageRootAbove(dir: string): string | null {
  let cur = dir;
  for (;;) {
    if (existsSync(join(cur, "package.json"))) return cur;
    if (existsSync(join(cur, ".git"))) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function warnIfSubdirWithoutPackageJson(targetCwd: string): void {
  if (existsSync(join(targetCwd, "package.json"))) return;
  const root = packageRootAbove(targetCwd);
  if (root) console.log(`warning: no package.json in ${targetCwd}; checks will be discovered at ${root}`);
}

function assertResumeFlagsSupported(flags: Flags): void {
  const unsupported: string[] = [];
  if (flags.agentSeen) unsupported.push("--agent");
  if (flags.cwdSeen) unsupported.push("--cwd");
  if (flags.modelSeen) unsupported.push("--model");
  if (flags.browserSeen) unsupported.push("--browser/--no-browser");
  if (flags.allowE2eSeen) unsupported.push("--allow-e2e");
  if (flags.yesSeen) unsupported.push("--yes");
  if (flags.dryRunSeen) unsupported.push("--dry-run");
  if (flags.forceSeen) unsupported.push("--force");
  if (unsupported.length) {
    throw new UsageError(
      `Usage: haqi resume [--approve-plan|--no-approve-plan] [--reverify] [--mock] (unsupported flag(s) for resume: ${unsupported.join(", ")}; resume uses the workflow's stored agent/cwd/model/browser settings)`,
    );
  }
}

async function cmdRun(task: string, flags: Flags): Promise<WorkflowRecord> {
  if (!task.trim()) throw new UsageError('Usage: haqi run "<task>" [--agent karpathy|matt|pstack] [--cwd <dir>] [--mock] [--force] (for a task starting with -, use -- <task>)');
  const opts = runOptions(flags);
  const controller = makeController(flags);
  // --force: archive + start atomically under one outer run lock (the lock is
  // re-entrant, so the controller's internal acquisition re-enters instantly).
  // Non-force path unchanged: the controller acquires the lock internally.
  let record: WorkflowRecord;
  if (flags.force) {
    record = await withWorkflowLock(async () => {
      await archiveExistingWorkflowLocked();
      warnIfSubdirWithoutPackageJson(opts.targetCwd);
      return controller.start(task, opts);
    });
  } else {
    warnIfSubdirWithoutPackageJson(opts.targetCwd);
    record = await controller.start(task, opts);
  }
  console.log(`\nRouted to ${record.agent} — ${record.routeReason}`);
  printRecord(record);
  if (record.state === "awaiting_plan_approval") console.log("\nPaused for plan approval: `haqi resume --approve-plan` to implement.");
  return record;
}

async function cmdPlan(task: string, flags: Flags): Promise<WorkflowRecord> {
  if (!task.trim()) throw new UsageError('Usage: haqi plan "<task>" [--force] (for a task starting with -, use -- <task>)');
  const opts = runOptions(flags, "plan");
  const controller = makeController(flags);
  // --force: archive + planOnly atomically under one outer run lock (re-entrant:
  // the controller's internal acquisition re-enters instantly). See cmdRun.
  let record: WorkflowRecord;
  if (flags.force) {
    record = await withWorkflowLock(async () => {
      await archiveExistingWorkflowLocked();
      warnIfSubdirWithoutPackageJson(opts.targetCwd);
      return controller.planOnly(task, opts);
    });
  } else {
    warnIfSubdirWithoutPackageJson(opts.targetCwd);
    record = await controller.planOnly(task, opts);
  }
  console.log(`\nRouted to ${record.agent} — ${record.routeReason}\n`);
  printRecord(record);
  return record;
}

async function cmdResume(flags: Flags): Promise<WorkflowRecord> {
  assertNoPositionals("resume", flags, "Usage: haqi resume [--approve-plan|--no-approve-plan] [--reverify] [--mock]");
  assertResumeFlagsSupported(flags);
  const controller = makeController(flags);
  const record = await controller.resume({ approvePlan: flags.approvePlan, reverify: flags.reverify });
  printRecord(record);
  return record;
}

/** Single-line, truncated branch for display; raw git fatal text becomes "(not a git repo)". */
function displayBranch(preview: Awaited<ReturnType<typeof previewPr>>): string {
  const first = (preview.branch.split(/\r?\n/)[0] ?? "").trim().slice(0, 80);
  if (!first || /^fatal:/i.test(first) || preview.blockers.some((b) => /not a git repository/i.test(b))) {
    return "(not a git repo)";
  }
  return first;
}

/** Diffstat with raw git fatal lines stripped (e.g. preview on a non-git target). */
function cleanDiffstat(diffstat: string): string {
  return diffstat
    .split(/\r?\n/)
    .filter((line) => !/^fatal:/i.test(line.trim()))
    .join("\n")
    .trim()
    .slice(0, 2000);
}

async function cmdPr(flags: Flags): Promise<void> {
  assertNoPositionals("pr", flags, "Usage: haqi pr [--yes|--dry-run]");
  // Serialize the whole load->modify->save flow under the cross-process run lock:
  // without it, a concurrent `resume --reverify` or second `pr --yes` loads a stale
  // rev and clobbers this process's saves (lost updates; stale revs also trip the
  // rev-CAS in saveWorkflow). Loading fresh inside the lock makes each pr flow
  // atomic across processes. No deadlock: previewPr/createPr (pr.ts) take only
  // their own branch lock under logs/, never the workflow runlock, and the
  // controller is not involved.
  await withWorkflowLock(async () => {
    const record = loadWorkflow();
    if (!record) throw new Error("No workflow. Run a task first.");
    const logger = makeLogger();
    const logState = (note: string): void =>
      logger.log("state", { workflowId: record.id, agent: record.agent ?? undefined, state: record.state, note });
    // Authorization is ephemeral: never let a stale persisted flag survive into a preview.
    if (record.config.prAuthorized) {
      record.config.prAuthorized = false;
      saveWorkflow(record);
    }
    if (record.config.mode === "plan") {
      throw new Error("Cannot create a PR for a plan-only workflow (mode=plan): nothing was implemented. Review the plan with `haqi status`, then start fresh with `haqi run` to implement.");
    }
    if (record.state !== "awaiting_manual_review" && record.state !== "creating_pr") {
      throw new Error(`PR creation requires state=awaiting_manual_review (current: ${record.state}).`);
    }
    const preview = await previewPr(record);
    console.log(`PR preview (branch ${displayBranch(preview)} -> ${preview.targetBranch}):`);
    console.log(`  title: ${preview.title}`);
    console.log(`  files: ${preview.changedFiles.join(", ") || "(none)"}`);
    const diffstat = cleanDiffstat(preview.diffstat);
    if (diffstat) console.log(diffstat);
    if (preview.blockers.length) {
      console.log(`  BLOCKERS: ${preview.blockers.join("; ")}`);
    }
    // --dry-run preview always exits 0, but blockers above are still shown.
    if (flags.dryRun) {
      console.log("\n--dry-run: no PR created.");
      return;
    }
    if (preview.blockers.length) {
      if (flags.yes) throw new Error("Cannot create PR until blockers are resolved.");
      return;
    }
    if (!flags.yes) {
      console.log("\nNo PR created. Re-run with `haqi pr --yes` to explicitly authorize push + PR creation.");
      return;
    }
    // Explicit authorization path. prAuthorized is set ONLY immediately before
    // createPr(record) (which requires it) and cleared in `finally` on both
    // success and failure, so the persisted record never retains authorization.
    if (record.state !== "creating_pr") {
      transition(record, "creating_pr", "explicitly authorized via `haqi pr --yes`");
    }
    saveWorkflow(record);
    logState("explicitly authorized via `haqi pr --yes`");
    record.config.prAuthorized = true;
    try {
      const { url } = await createPr(record);
      record.prUrl = url;
      transition(record, "completed", `PR created: ${url}`);
      console.log(`\nPR created: ${url}`);
    } catch (err) {
      try { transition(record, "awaiting_manual_review", "PR creation failed; back to review"); } catch { /* keep state */ }
      throw err;
    } finally {
      record.config.prAuthorized = false;
      saveWorkflow(record);
      const finalState: string = record.state; // transition() mutated it; TS narrowing still sees the pre-PR state
      logState(finalState === "completed" ? `PR created: ${record.prUrl}` : "PR creation failed; back to manual review");
    }
  });
}

/** Spawn pi and mirror its exit: normal code, 128+signo when killed by a signal, 127 when pi cannot be found. */
function spawnPi(args: string[], env: NodeJS.ProcessEnv, cwd: string | undefined, label: string): void {
  const child = spawn("pi", args, { stdio: "inherit", env, cwd });
  // Forward termination signals to pi: a signal sent only to this wrapper would
  // otherwise orphan the child. The exit mirror below then reports 128+signo.
  let pendingSignal: NodeJS.Signals | null = null;
  const forward = (sig: NodeJS.Signals): void => {
    if (pendingSignal) return;
    pendingSignal = sig;
    try { child.kill(sig); } catch { /* child already gone */ }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("exit", (code, signal) => {
    process.removeListener("SIGINT", forward);
    process.removeListener("SIGTERM", forward);
    const sig = pendingSignal ?? signal;
    if (sig) {
      const signo = (OS_CONSTANTS.signals as Record<string, number>)[sig];
      process.exit(signo ? 128 + signo : 1);
    }
    process.exit(code ?? 0);
  });
  child.on("error", (err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`Failed to launch ${label}: pi not found on PATH (\`which pi\`). Install pi or fix PATH.`);
    } else {
      console.error(`Failed to launch ${label}: ${err.message}`);
    }
    process.exit(127);
  });
}

/** Launch the user's existing `pi` binary, fully isolated to this harness. */
function cmdPi(flags: Flags, extra: string[], agent: AgentId = "main"): void {
  const def = AGENTS[agent];
  if (!def) {
    console.error(`--agent must be one of: ${Object.keys(AGENTS).join(", ")} (got "${agent}")`);
    process.exit(2);
  }
  // Validate the spawn cwd ourselves (clear error) rather than letting spawn fail like a missing pi binary.
  const spawnCwd = flags.cwd ? resolve(flags.cwd) : process.cwd();
  let cwdOk = false;
  try {
    cwdOk = statSync(spawnCwd).isDirectory();
  } catch {
    cwdOk = false;
  }
  if (!cwdOk) {
    console.error(`--cwd does not exist or is not a directory: ${spawnCwd}`);
    process.exit(2);
  }
  const env = { ...process.env, PI_CODING_AGENT_DIR: PATHS.agentDir, PI_OFFLINE: process.env.PI_OFFLINE ?? "1" };
  const args: string[] = [
    "--no-context-files", // no global or parent AGENTS.md discovery
    "--no-extensions", // no global/project extensions
    "--no-prompt-templates",
    "--no-themes",
    "--session-dir", join(PATHS.sessionsDir, agent),
    "--append-system-prompt", join(PATHS.agentsDir, def.promptFile),
  ];
  // Explicit per-agent skills only (main: task-routing skill only; specialists load their own sets, never main's). --no-skills + explicit --skill paths.
  args.push("--no-skills");
  if (def.skillsSubdir) {
    for (const s of loadAgentSkills(agent)) args.push("--skill", s.baseDir);
  }
  // HAQI_MODEL applies in pi mode when no explicit --model was given (repeated --model: last wins, handled by the caller).
  const model = flags.model ?? process.env.HAQI_MODEL;
  if (model) args.push("--model", model);
  // NOTE: no --cwd is passed to pi (pi 1.6 has no such option); the spawn cwd below already applies it.
  args.push(...extra);
  console.error(`[haqi] launching pi for agent=${agent} with PI_CODING_AGENT_DIR=${PATHS.agentDir} (isolated; global ~/.pi untouched)`);
  spawnPi(args, env, spawnCwd, "pi");
}

function cmdAuth(extra: string[]): void {
  // pi applies a bare `--agent-dir` token (anywhere before `--`) over
  // PI_CODING_AGENT_DIR before dispatching `auth`, which would silently
  // redirect credentials away from haqi's local agent dir. Reject it (exit 2).
  for (const a of extra) {
    if (a === "--") break;
    if (a === "--agent-dir" || a.startsWith("--agent-dir=")) {
      throw new UsageError(
        "--agent-dir is not allowed through `haqi auth`: it would override haqi's isolated local agent dir (.pi-agent). Remove --agent-dir and retry.",
      );
    }
  }
  const env = { ...process.env, PI_CODING_AGENT_DIR: PATHS.agentDir };
  spawnPi(["auth", ...extra], env, undefined, "pi auth");
}

async function cmdDoctor(flags: Flags): Promise<void> {
  assertNoPositionals("doctor", flags, "Usage: haqi doctor [--cwd <dir>] [--allow-e2e]");
  const target = resolveTargetCwd(flags.cwd ? resolve(flags.cwd) : undefined);
  console.log("Haqi Harness doctor");
  console.log(`  harness root:    ${PATHS.root}`);
  console.log(`  isolated agent:  ${PATHS.agentDir} (PI_CODING_AGENT_DIR equivalent; global ~/.pi/agent is NOT read by SDK runs)`);
  console.log(`  local auth file: ${existsSync(PATHS.authPath) ? "present (.pi-agent/auth.json)" : "absent — run \`haqi auth login\` or set a provider API key env var"}`);
  console.log(`  .pi-agent/settings.json used only by \`haqi pi\` subprocess mode: ${existsSync(join(PATHS.agentDir, "settings.json"))}`);
  console.log(`  target cwd:      ${target}`);
  const checks = discoverChecks(target, flags.allowE2e);
  console.log(`  target checks:   ${checks.scripts.join(", ") || "(none whitelisted)"}${checks.blocked.length ? `; blocked E2E: ${checks.blocked.join(", ")}` : ""}`);
  for (const id of ["main", "pstack", "matt", "karpathy"] as const) {
    const n = loadAgentSkills(id).length;
    console.log(`  skills[${id}]: ${n}`);
  }
  const { execSync } = await import("node:child_process");
  try {
    console.log(`  pi binary:       ${execSync("which pi").toString().trim()} (${execSync("pi --version").toString().trim()})`);
  } catch {
    console.log("  pi binary:       not found on PATH (SDK runs still work via npm dependency)");
  }
  console.log(`  runtime mode:    ${flags.mock || process.env.HAQI_MOCK === "1" || process.env.HAQI_RUNTIME === "mock" ? "mock" : "pi-sdk"}  model: ${flags.model ?? process.env.HAQI_MODEL ?? "(first available)"}`);
}

/** Layer flags parsed from one interactive line over the `start` flags. approvePlan is tri-state: an explicit inner value (incl. false from --no-approve-plan) wins over base. */
function mergeFlags(base: Flags, parsed: Flags): Flags {
  const approvePlan = parsed.approvePlan ?? base.approvePlan;
  return {
    ...base,
    ...parsed,
    positional: parsed.positional,
    mock: base.mock || parsed.mock,
    approvePlan,
    noApprovePlan: approvePlan === false,
    allowE2e: base.allowE2e || parsed.allowE2e,
    yes: base.yes || parsed.yes,
    dryRun: base.dryRun || parsed.dryRun,
    browser: parsed.browser ?? base.browser,
    agent: parsed.agent ?? base.agent,
    cwd: parsed.cwd ?? base.cwd,
    model: parsed.model ?? base.model,
    reverify: base.reverify || parsed.reverify,
    force: base.force || parsed.force,
    // Presence markers describe only the inner line, so start-level defaults never trip resume rejection.
    agentSeen: parsed.agentSeen ?? false,
    cwdSeen: parsed.cwdSeen ?? false,
    modelSeen: parsed.modelSeen ?? false,
    browserSeen: parsed.browserSeen ?? false,
    allowE2eSeen: parsed.allowE2eSeen ?? false,
    yesSeen: parsed.yesSeen ?? false,
    dryRunSeen: parsed.dryRunSeen ?? false,
    forceSeen: parsed.forceSeen ?? false,
  };
}

/**
 * Flags for an interactive `resume ...` line: parse its tokens, layered over
 * `start` flags, minus the start-level agent/cwd/model/browser/allowE2e —
 * resume uses the workflow's stored settings (inner-line flags are rejected
 * by assertResumeFlagsSupported, so start-level ones must not leak through).
 */
function resumeFlags(base: Flags, args: string[]): Flags {
  return {
    ...mergeFlags(base, parseFlags(args)),
    positional: [],
    agent: undefined,
    cwd: undefined,
    model: undefined,
    browser: undefined,
    allowE2e: false,
  };
}

async function cmdStart(flags: Flags): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log("haqi start is interactive. Non-TTY detected — showing help. Use: haqi run \"<task>\"");
    printHelp();
    return;
  }
  console.log("Haqi Harness — interactive. Commands: run <task> | plan <task> | status | review | resume --approve-plan | agents | skills | exit");
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "haqi> " });
  rl.prompt();
  // Sticky failure: any inner failed verification or thrown inner error makes
  // the final `exit` code nonzero (like the one-shot CLI), not always 0.
  let anyFailed = false;
  const noteFailedVerification = (record: WorkflowRecord): void => {
    if (hasFailedVerification(record)) {
      anyFailed = true;
      console.log("\nNote: this command finished with failed verification (haqi start will exit 1).");
    }
  };
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); continue; }
    if (/^(exit|quit)$/i.test(trimmed)) { rl.close(); break; }
    try {
      const [rawCmd, ...rest] = trimmed.split(/\s+/);
      const cmd = (rawCmd ?? "").toLowerCase();
      if (cmd === "run" || cmd === "plan") {
        // Parse inner flags (`run --agent karpathy fix bug` works), layered over the start flags.
        const inner = mergeFlags(flags, parseFlags(rest));
        const task = inner.positional.join(" ").replace(/^"|"$/g, "");
        if (cmd === "run") noteFailedVerification(await cmdRun(task, inner));
        else noteFailedVerification(await cmdPlan(task, inner));
      }
      else if (cmd === "status" || cmd === "review") printRecord(loadWorkflow());
      else if (cmd === "resume") noteFailedVerification(await cmdResume(resumeFlags(flags, rest)));
      else if (cmd === "agents") console.log(agentsSummary());
      else if (cmd === "skills") console.log(skillsSummary());
      // Unknown commands (incl. `pr`, not a REPL command) also fail the session,
      // like thrown inner errors — a scripted REPL must not exit 0 on a typo.
      else { anyFailed = true; console.log(`Unknown command "${cmd}". Try: run/plan/status/review/resume/agents/skills/exit`); }
    } catch (err) {
      anyFailed = true;
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    rl.prompt();
  }
  if (anyFailed) process.exitCode = 1;
}

function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(PATHS.root, "package.json"), "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch { /* fall through */ }
  return "unknown";
}

/**
 * Pi passthrough flags that would override haqi's own isolation/session arguments
 * (haqi appends its --session-dir/--skill/--no-* flags first, so a user duplicate
 * would win). Returns the canonical flag name when a token conflicts, else null.
 */
const PI_CONFLICTING_FLAGS: readonly string[] = [
  "--session-dir", "--no-extensions", "--no-skills", "--skill", "--no-context-files",
  "--extension", "--session", "--continue", "--resume",
  // --agent-dir overrides PI_CODING_AGENT_DIR inside pi (bare space form);
  // --approve trusts project-local resources; --fork/--session-id/--export
  // bypass the isolated session dir; --theme/--prompt-template load explicit
  // paths despite --no-themes/--no-prompt-templates; --system-prompt replaces
  // the base prompt haqi's append file layers onto.
  "--agent-dir", "--approve", "-a", "--fork", "--session-id", "--export",
  "--theme", "--use-theme", "--prompt-template", "--system-prompt",
  "-e", "-c", "-r", "-ne", "-ns", "-nc",
];

function conflictingPiFlag(arg: string): string | null {
  for (const flag of PI_CONFLICTING_FLAGS) {
    if (arg === flag) return flag;
    if (flag.startsWith("--") && arg.startsWith(`${flag}=`)) return flag;
  }
  return null;
}

function printHelp(): void {
  console.log(`Haqi Harness — project-local Pi orchestrator (Main routes; Pstack/Matt/Karpathy specialise)

Commands:
  haqi start                          Interactive loop
  haqi run "<task>" [flags]           Route + implement behind workflow gates (stops at manual review)
  haqi plan "<task>" [flags]          Investigate + plan only (no implementation)
  haqi resume [--approve-plan] [--reverify] [--mock]  Resume paused workflow (plan approval / interrupted)
  haqi status                         Show active workflow + state
  haqi review                         Show changes/checks awaiting manual review
  haqi pr [--yes|--dry-run]           Preview PR; --yes explicitly authorizes push + PR creation
  haqi agents                         Agents + skill inventories
  haqi skills                         All local skills + sources
  haqi pi --agent=main|pstack|matt|karpathy   Launch isolated pi CLI for one agent
  haqi auth [args]                    pi auth against the LOCAL agent dir (.pi-agent/auth.json)
  haqi doctor                         Isolation/runtime diagnostics
  haqi --version                      Print version

Flags: --agent <id>  --cwd <dir>  --model provider/id  --mock  --approve-plan/--no-approve-plan
       --browser/--no-browser  --allow-e2e (never needed for normal runs)  --reverify (resume)  --force (run|plan: archive active workflow)
       Boolean flags accept =true/=false (e.g. --mock=false); --approve-plan/--no-approve-plan last one wins.
       A task starting with - : haqi run -- <task>. Global flags go after the command (haqi run --mock "<task>").

Env: HAQI_MODEL, HAQI_THINKING, HAQI_MOCK=1, HAQI_BROWSER_URL, provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...)
Isolation: SDK runs use .pi-agent/ + custom ResourceLoader; global ~/.pi/agent is never read or written.`);
}

async function main(): Promise<void> {
  ensureDirs();
  loadDotEnv();
  const argv = process.argv.slice(2);
  const command = argv[0] ?? "help";
  const rest = argv.slice(1);

  // Pre-dispatch interception: -h/--help/help and --version before any flag parsing.
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }
  if (command === "--version" || command === "-v") {
    console.log(packageVersion());
    return;
  }
  // Global flags before the command are not supported: clear error with a hint (exit 2).
  if (command.startsWith("-")) {
    console.error(`Unknown command/flag: ${command}`);
    console.error(`Global flags go after the command, e.g. \`haqi run --mock "<task>"\` (got \`${command} ...\`). Try \`haqi --help\`.`);
    process.exit(2);
  }

  // `auth`: raw passthrough like `pi` — rest goes to `pi auth ...` untouched (so `auth --help` works).
  if (command === "auth") {
    cmdAuth(rest);
    return;
  }

  if (command === "pi") {
    // Pi passthrough: only extract haqi's own flags, and only before the first `--`;
    // everything from `--` on is passed to pi verbatim.
    // --agent is validated (against AGENTS keys incl. main) before any spawn; invalid/missing -> exit 2.
    const flags: Flags = { positional: [], mock: false, noApprovePlan: false, allowE2e: false, yes: false, dryRun: false, reverify: false, force: false };
    const passthrough: string[] = [];
    let piAgent: AgentId = "main";
    let afterSeparator = false;
    try {
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i] as string;
        if (!afterSeparator && a === "--") {
          afterSeparator = true;
          passthrough.push(a);
          continue;
        }
        if (afterSeparator) {
          passthrough.push(a);
          continue;
        }
        if (a === "--agent") { piAgent = parseAgentId(valueAfter(rest, i, a)); i++; }
        else if (a.startsWith("--agent=")) piAgent = parseAgentId(a.slice(8));
        else if (a === "--cwd") { flags.cwd = valueAfter(rest, i, a); i++; }
        else if (a.startsWith("--cwd=")) flags.cwd = inlineValue(a, "--cwd=", "--cwd");
        else if (a === "--model") { flags.model = valueAfter(rest, i, a); i++; }
        else if (a.startsWith("--model=")) flags.model = inlineValue(a, "--model=", "--model");
        else {
          const conflict = conflictingPiFlag(a);
          if (conflict) {
            throw new UsageError(
              `pi passthrough flag ${conflict} is not allowed through \`haqi pi\`: it would override haqi's isolation/session settings (haqi already passes its own). Remove ${conflict} and retry.`,
            );
          }
          passthrough.push(a);
        }
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
    cmdPi(flags, passthrough, piAgent);
    return;
  }

  // Per-command help/version: `<cmd> --help` / `<cmd> --version` (before any
  // `--` separator) prints help/version, exit 0. pi/auth dispatched above are exempt.
  // Value-aware walk: a token consumed as the value of --agent/--cwd/--model is
  // skipped, so `run --cwd --version x` falls through to parseFlags' UsageError
  // instead of printing the version. `--flag=value` forms are single tokens.
  const VALUE_FLAGS = new Set(["--agent", "--cwd", "--model"]);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] as string;
    if (token === "--") break;
    if (VALUE_FLAGS.has(token)) { i++; continue; }
    if (token === "--help" || token === "-h") {
      printHelp();
      return;
    }
    if (token === "--version" || token === "-v") {
      console.log(packageVersion());
      return;
    }
  }

  let flags: Flags;
  try {
    flags = parseFlags(rest);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  // Graceful SIGINT/SIGTERM marking for workflow commands only; pi/auth dispatched
  // above manage their own child process via spawnPi signal forwarding.
  if (command === "run" || command === "plan" || command === "resume" || command === "start") {
    installWorkflowSignalHandlers();
  }
  switch (command) {
    case "start":
      await cmdStart(flags);
      break;
    case "run": {
      const record = await cmdRun(flags.positional.join(" "), flags);
      if (hasFailedVerification(record)) {
        console.log("\nExiting nonzero (1) due to failed verification.");
        process.exitCode = 1;
      }
      break;
    }
    case "plan":
      await cmdPlan(flags.positional.join(" "), flags);
      break;
    case "resume": {
      const record = await cmdResume(flags);
      if (hasFailedVerification(record)) {
        console.log("\nExiting nonzero (1) due to failed verification.");
        process.exitCode = 1;
      }
      break;
    }
    case "status":
    case "review":
      assertNoPositionals(command, flags, `Usage: haqi ${command}`);
      printRecord(loadWorkflow());
      break;
    case "pr":
      await cmdPr(flags);
      break;
    case "agents":
      assertNoPositionals(command, flags, "Usage: haqi agents");
      console.log(agentsSummary());
      break;
    case "skills":
      assertNoPositionals(command, flags, "Usage: haqi skills");
      console.log(skillsSummary());
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "pi":
    case "auth":
      // handled above (early return, raw passthrough)
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(`\nhaqi: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(err instanceof UsageError ? 2 : 1);
});
