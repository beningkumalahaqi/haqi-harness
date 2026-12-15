import { execFile } from "node:child_process";
import { join } from "node:path";
import { existsSync as fsExists, readFileSync as fsRead } from "node:fs";
import type { CheckResult } from "./workflow-state.js";

/** Whitelist of npm scripts the harness will auto-run. Playwright/E2E are never auto-run unless explicitly allowed. */
export const VERIFIABLE_SCRIPTS = ["test", "typecheck", "lint", "build", "check"] as const;
const BLOCKED_RE = /(puppeteer|selenium|webdriverio|wdio|detox|maestro|protractor|testcafe|cypress|playwright|end-to-end|\be2e\b)/i;
const MAX_TRANSITIVE_DEPTH = 3;
const SCRIPT_TIMEOUT_MS = 300_000;
const MAX_DETAIL_CHARS = 3000;

export type VerificationStatus = "passed" | "failed" | "not_verified";

export interface DiscoveredChecks {
  scripts: string[];
  blocked: string[];
  hasPackageJson: boolean;
}

function scriptBody(scripts: Record<string, unknown>, name: string): string {
  const value = scripts[name];
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

function isDirectlyBlocked(name: string, scripts: Record<string, unknown>): boolean {
  return BLOCKED_RE.test(name) || BLOCKED_RE.test(scriptBody(scripts, name));
}

function matchedBlockedTerm(name: string, scripts: Record<string, unknown>): string {
  const byName = BLOCKED_RE.exec(name);
  if (byName) return byName[0];
  const byBody = BLOCKED_RE.exec(scriptBody(scripts, name));
  return byBody ? byBody[0] : "";
}

function directBlockedReason(name: string, scripts: Record<string, unknown>): string {
  const byName = BLOCKED_RE.test(name);
  const byBody = BLOCKED_RE.test(scriptBody(scripts, name));
  const where = byName && byBody ? "name and body match" : byName ? "name matches" : "body matches";
  const term = matchedBlockedTerm(name, scripts);
  return `script "${name}" is blocked by E2E policy because its ${where} a blocked E2E pattern${term ? ` ("${term}")` : ""}`;
}

function referencedScriptNames(body: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined): void => {
    if (name && !seen.has(name)) {
      seen.add(name);
      refs.push(name);
    }
  };
  for (const match of body.matchAll(/\bnpm\s+(?:run|run-script)\s+["']?([A-Za-z0-9:_.\-]+)["']?/g)) {
    add(match[1]);
  }
  for (const _match of body.matchAll(/\bnpm\s+(?:test|t)\b/g)) {
    add("test");
  }
  return refs;
}

function isLifecycleDuplicate(name: string, present: ReadonlySet<string>): boolean {
  const match = /^(?:pre|post)(.+)$/.exec(name);
  return match !== null && present.has(match[1]);
}

/**
 * Return a human-readable reason if `name` is blocked directly, via one of
 * its pre/post lifecycle scripts, or transitively via `npm run` / `npm test`
 * references in its (or a lifecycle script's) body. Expansion is bounded to
 * MAX_TRANSITIVE_DEPTH hops and is cycle-safe (path-based visited set).
 */
function blockedReasonFor(
  name: string,
  scripts: Record<string, unknown>,
  path: ReadonlySet<string>,
  depth: number,
): string | null {
  if (path.has(name)) return null;
  if (!(name in scripts)) {
    if (BLOCKED_RE.test(name)) {
      return `script "${name}" is blocked by E2E policy because its name matches a blocked E2E pattern ("${name}")`;
    }
    return null;
  }
  if (isDirectlyBlocked(name, scripts)) return directBlockedReason(name, scripts);
  if (depth >= MAX_TRANSITIVE_DEPTH) return null;

  const nextPath = new Set(path);
  nextPath.add(name);
  for (const prefix of ["pre", "post"] as const) {
    const lifecycle = `${prefix}${name}`;
    if (lifecycle in scripts) {
      const reason = blockedReasonFor(lifecycle, scripts, nextPath, depth + 1);
      if (reason) {
        return `lifecycle script "${lifecycle}" for "${name}" is blocked: ${reason} — "${name}" is blocked because npm automatically runs its lifecycle (pre/post) scripts`;
      }
    }
  }
  for (const ref of referencedScriptNames(scriptBody(scripts, name))) {
    const reason = blockedReasonFor(ref, scripts, nextPath, depth + 1);
    if (reason) {
      return `script "${name}" references blocked script "${ref}" (transitive npm run/npm test reference): ${reason}`;
    }
  }
  return null;
}

interface BlockedEntry {
  name: string;
  reason: string;
}

interface CheckAnalysis {
  hasPackageJson: boolean;
  parseError: boolean;
  scriptsMap: Record<string, unknown>;
  present: string[];
  whitelistedPresent: string[];
  safeWhitelisted: string[];
  runnableBlocked: string[];
  blockedEntries: BlockedEntry[];
  blockedReasons: Record<string, string>;
}

function analyzeChecks(targetCwd: string): CheckAnalysis {
  const empty: CheckAnalysis = {
    hasPackageJson: false,
    parseError: false,
    scriptsMap: {},
    present: [],
    whitelistedPresent: [],
    safeWhitelisted: [],
    runnableBlocked: [],
    blockedEntries: [],
    blockedReasons: {},
  };
  const pkgPath = join(targetCwd, "package.json");
  if (!fsExists(pkgPath)) return empty;
  let scriptsMap: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fsRead(pkgPath, "utf8")) as { scripts?: unknown };
    if (parsed.scripts !== null && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) {
      scriptsMap = parsed.scripts as Record<string, unknown>;
    }
  } catch {
    return { ...empty, hasPackageJson: true, parseError: true };
  }

  const present = Object.keys(scriptsMap);
  const presentSet = new Set(present);
  const whitelistedPresent = VERIFIABLE_SCRIPTS.filter((n) => n in scriptsMap) as unknown as string[];
  const whitelistedSet = new Set(whitelistedPresent);

  const runnableBlocked = present.filter(
    (n) => isDirectlyBlocked(n, scriptsMap) && !isLifecycleDuplicate(n, presentSet),
  );

  const blockedEntries: BlockedEntry[] = [];
  const blockedReasons: Record<string, string> = {};
  for (const name of present) {
    let reason: string | null = null;
    if (isDirectlyBlocked(name, scriptsMap)) {
      reason = directBlockedReason(name, scriptsMap);
    } else if (whitelistedSet.has(name)) {
      reason = blockedReasonFor(name, scriptsMap, new Set(), 0);
    }
    if (reason) {
      blockedEntries.push({ name, reason });
      blockedReasons[name] = reason;
    }
  }

  const safeWhitelisted = whitelistedPresent.filter(
    (name) => blockedReasonFor(name, scriptsMap, new Set(), 0) === null,
  );

  return {
    hasPackageJson: true,
    parseError: false,
    scriptsMap,
    present,
    whitelistedPresent,
    safeWhitelisted,
    runnableBlocked,
    blockedEntries,
    blockedReasons,
  };
}

export function discoverChecks(targetCwd: string, allowE2e = false): DiscoveredChecks {
  const analysis = analyzeChecks(targetCwd);
  if (!analysis.hasPackageJson) return { scripts: [], blocked: [], hasPackageJson: false };
  if (allowE2e) {
    // Extended runnable set: whitelisted scripts plus the directly blocked
    // scripts present in package.json (excluding pre/post lifecycle
    // duplicates, which npm runs automatically via the main script).
    const scripts = [
      ...analysis.whitelistedPresent,
      ...analysis.runnableBlocked.filter((n) => !analysis.whitelistedPresent.includes(n)),
    ];
    return { scripts, blocked: [], hasPackageJson: true };
  }
  return {
    scripts: [...analysis.safeWhitelisted],
    blocked: analysis.blockedEntries.map((entry) => entry.name),
    hasPackageJson: true,
  };
}

function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "");
}

function truncateDetail(text: string, maxChars = MAX_DETAIL_CHARS): string {
  const clean = stripAnsi(text);
  const lines = clean.split("\n");
  if (clean.length <= maxChars && lines.length <= 40) return clean;

  const head = lines.slice(0, 15);
  const tail = lines.length > 40 ? lines.slice(-25) : [];
  const omittedLines = Math.max(0, lines.length - head.length - tail.length);
  const marker =
    omittedLines > 0
      ? `... [truncated ${omittedLines} lines — showing first 15 and last ${tail.length} lines] ...`
      : `... [truncated — output exceeded ${maxChars} chars] ...`;

  if (tail.length > 0) {
    const candidate = [...head, marker, ...tail].join("\n");
    if (candidate.length <= maxChars) return candidate;
  }

  // Character budget exceeded (long lines): keep the head of the output and
  // the tail of the output within maxChars around the marker.
  const available = Math.max(0, maxChars - marker.length - 2);
  const headBudget = Math.floor(available * 0.4);
  let headText = head.join("\n");
  if (headText.length > headBudget) headText = headText.slice(0, headBudget);
  const tailBudget = Math.max(0, available - headText.length);
  let tailText = (tail.length > 0 ? tail.join("\n") : clean);
  if (tailText.length > tailBudget) tailText = tailText.slice(-tailBudget);
  if (!tailText) return headText ? `${headText}\n${marker}` : marker;
  return `${headText}\n${marker}\n${tailText}`;
}

function isNoOpScript(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return true;
  const segments = trimmed
    .split(/&&|\|\||;/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return true;
  return segments.every((segment) => /^(?:true|:|echo(?:\s.*)?|exit\s+0)$/s.test(segment));
}

interface RunResult {
  code: number;
  out: string;
  timedOut: boolean;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = SCRIPT_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`;
      if (!err) {
        resolve({ code: 0, out, timedOut: false });
        return;
      }
      const error = err as NodeJS.ErrnoException & { killed?: boolean };
      const timedOut = error.code === "ETIMEDOUT" || error.killed === true;
      let code: number;
      if (error.code === "ENOENT") code = 127;
      else if (typeof error.code === "number") code = error.code;
      else code = 1;
      resolve({ code, out, timedOut });
    });
  });
}

function runNpmScript(name: string, cwd: string): Promise<RunResult> {
  if (process.platform === "win32") {
    // execFile without a shell cannot launch npm.cmd (a batch file). Route
    // through cmd.exe with a joined command built only from a validated
    // script name (whitelist names and ordinary extended names are safe).
    if (!/^[A-Za-z0-9:_.\-]+$/.test(name)) {
      return Promise.resolve({
        code: 1,
        out: `refusing to run script with unsafe name on win32: ${name}`,
        timedOut: false,
      });
    }
    return run("cmd.exe", ["/d", "/s", "/c", `npm run ${name}`], cwd);
  }
  return run("npm", ["run", name], cwd);
}

/**
 * Run relevant checks for the target project. Inspects package.json first;
 * records skipped/blocked honestly. Never runs Playwright/E2E unless allowE2e.
 */
export async function runVerification(targetCwd: string, opts: { allowE2e?: boolean } = {}): Promise<CheckResult[]> {
  const allowE2e = opts.allowE2e ?? false;
  const analysis = analyzeChecks(targetCwd);
  const results: CheckResult[] = [];

  if (!analysis.hasPackageJson) {
    results.push({
      name: "discover",
      command: null,
      status: "skipped",
      detail: "No package.json in target; no npm checks discovered. Run the project's own checks manually if applicable.",
    });
    return results;
  }

  if (!allowE2e) {
    for (const entry of analysis.blockedEntries) {
      results.push({
        name: entry.name,
        command: null,
        status: "skipped",
        detail: `Blocked by harness policy (E2E/Playwright not auto-run): ${entry.name} — ${entry.reason}`,
      });
    }
  }

  const scripts = allowE2e ? analysis.whitelistedPresent : analysis.safeWhitelisted;
  const runnableBlocked = allowE2e ? analysis.runnableBlocked : [];
  const toRun = [...scripts, ...runnableBlocked.filter((n) => !scripts.includes(n))];

  if (toRun.length === 0) {
    if (results.length === 0) {
      results.push({
        name: "discover",
        command: null,
        status: "skipped",
        detail: analysis.parseError
          ? "Could not parse package.json scripts; no whitelisted scripts (test/typecheck/lint/build/check) discovered."
          : "No whitelisted scripts (test/typecheck/lint/build/check) in package.json.",
      });
    }
    return results;
  }

  for (const name of toRun) {
    const { code, out, timedOut } = await runNpmScript(name, targetCwd);
    const timeoutNote = timedOut
      ? `timeout: command timed out after ${SCRIPT_TIMEOUT_MS / 1000}s (${SCRIPT_TIMEOUT_MS}ms)`
      : "";
    const noOp = isNoOpScript(scriptBody(analysis.scriptsMap, name));
    const warning = noOp ? "warning: appears to be a no-op script" : "";
    const prefix = timeoutNote ? `${timeoutNote}\n` : "";
    const suffix = warning ? `\n${warning}` : "";
    const budget = Math.max(500, MAX_DETAIL_CHARS - prefix.length - suffix.length);
    let detail = truncateDetail(out, budget).trim();
    if (!detail) detail = `(exit ${code}, no output)`;
    detail = `${prefix}${detail}${suffix}`;
    results.push({
      name,
      command: `npm run ${name}`,
      status: code === 0 ? "passed" : "failed",
      exitCode: code,
      detail,
    });
  }
  return results;
}

export function hasFailures(checks: CheckResult[]): boolean {
  return checks.some((c) => c.status === "failed");
}

export function verificationStatus(checks: CheckResult[]): VerificationStatus {
  if (checks.some((c) => c.status === "failed")) return "failed";
  if (checks.some((c) => c.status === "passed")) return "passed";
  return "not_verified";
}
