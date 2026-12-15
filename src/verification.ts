import { execFile } from "node:child_process";
import { join } from "node:path";
import { existsSync as fsExists, readFileSync as fsRead } from "node:fs";
import type { CheckResult } from "./workflow-state.js";

/** Whitelist of npm scripts the harness will auto-run. Playwright/E2E are never auto-run unless explicitly allowed. */
export const VERIFIABLE_SCRIPTS = ["test", "typecheck", "lint", "build", "check"] as const;
const BLOCKED_RE = /(puppeteer|selenium|webdriverio|wdio|detox|maestro|protractor|testcafe|cypress|playwright|end-to-end|(?<![A-Za-z0-9])e2e(?![A-Za-z0-9]))/i;
const MAX_TRANSITIVE_DEPTH = 50;
const MAX_EXPANSIONS = 10_000;
const SCRIPT_TIMEOUT_MS = 300_000;
const MAX_DETAIL_CHARS = 3000;
const RUN_MAX_BUFFER = 16 * 1024 * 1024;

export type VerificationStatus = "passed" | "failed" | "not_verified";

export interface DiscoveredChecks {
  scripts: string[];
  blocked: string[];
  hasPackageJson: boolean;
  /** pre/post lifecycle scripts npm will run for the selected scripts (present only when non-empty). */
  lifecycle?: string[];
}

function scriptBody(scripts: Record<string, unknown>, name: string): string {
  const value = scripts[name];
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

/**
 * Shell-dequoted copy for matching: joins backslash-newline continuations,
 * removes backslash escapes and quote characters, so `play\wright`,
 * `play''wright` and `'play'wright` all collapse to `playwright`.
 * Fail-closed: false positives here only block more scripts.
 */
function normalizeBody(body: string): string {
  return body
    .replace(/\\[ \t]*\r?\n/g, "")
    .replace(/\\(.)/gs, "$1")
    .replace(/['"]/g, "");
}

function matchesBlocked(text: string): boolean {
  return BLOCKED_RE.test(text) || BLOCKED_RE.test(normalizeBody(text));
}

function isDirectlyBlocked(name: string, scripts: Record<string, unknown>): boolean {
  return matchesBlocked(name) || matchesBlocked(scriptBody(scripts, name));
}

function matchedBlockedTerm(name: string, scripts: Record<string, unknown>): string {
  const byName = BLOCKED_RE.exec(name) ?? BLOCKED_RE.exec(normalizeBody(name));
  if (byName) return byName[0];
  const body = scriptBody(scripts, name);
  const byBody = BLOCKED_RE.exec(body) ?? BLOCKED_RE.exec(normalizeBody(body));
  return byBody ? byBody[0] : "";
}

function directBlockedReason(name: string, scripts: Record<string, unknown>): string {
  const byName = matchesBlocked(name);
  const byBody = matchesBlocked(scriptBody(scripts, name));
  const where = byName && byBody ? "name and body match" : byName ? "name matches" : "body matches";
  const term = matchedBlockedTerm(name, scripts);
  return `script "${name}" is blocked by E2E policy because its ${where} a blocked E2E pattern${term ? ` ("${term}")` : ""}`;
}

const RUNNER_NAMES = new Set(["npm", "npx", "pnpm", "yarn", "bun"]);
const VALUE_FLAGS = new Set([
  "--prefix", "--workspace", "--workspaces", "-w", "--dir", "-C",
  "--registry", "--loglevel", "--cache", "--userconfig", "--store-dir", "--global-dir",
]);
const YARN_BUILTINS = new Set([
  "add", "remove", "install", "init", "create", "dlx", "exec", "help", "config", "set", "get",
  "publish", "pack", "link", "unlink", "import", "info", "why", "version", "node",
  "workspace", "workspaces", "global", "cache", "check", "clean", "dedupe", "plugin",
]);

function runnerBase(token: string): string {
  const trimmed = token.replace(/^[(/]+/, "").replace(/[;|&)]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? trimmed;
  return base.replace(/\.(cmd|exe|bat)$/i, "");
}

/** Skip flag tokens starting at `i`; flags known to take a separate value consume it too. */
function skipFlags(tokens: string[], i: number): number {
  let j = i;
  while (j < tokens.length) {
    const flag = tokens[j];
    if (!flag || !flag.startsWith("-") || flag === "-") break;
    j += 1;
    if (VALUE_FLAGS.has(flag) && !flag.includes("=") && j < tokens.length) j += 1;
  }
  return j;
}

function bodySegmentTokens(body: string): string[][] {
  return normalizeBody(body)
    .split(/&&|\|\||;|\||\n/)
    .map((segment) => segment.trim().split(/\s+/).filter((t) => t.length > 0));
}

function cleanRefToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  const cleaned = token.replace(/^[()]+/, "").replace(/[()]+$/, "");
  return /^[A-Za-z0-9:_.\-]+$/.test(cleaned) ? cleaned : undefined;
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
  for (const tokens of bodySegmentTokens(body)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;
      const base = runnerBase(token);
      if (!RUNNER_NAMES.has(base)) continue;
      const j = skipFlags(tokens, i + 1);
      if (j >= tokens.length) continue;
      const sub = tokens[j];
      if (!sub) continue;
      if (sub === "test" || sub === "t") {
        add("test");
      } else if (sub === "run" || sub === "run-script") {
        add(cleanRefToken(tokens[skipFlags(tokens, j + 1)]));
      } else if (base === "yarn" && !YARN_BUILTINS.has(sub)) {
        add(cleanRefToken(sub));
      }
    }
  }
  return refs;
}

/**
 * True when a runner invocation's target script is computed dynamically
 * (`npm run $S`, `npm run ${S}`, backtick substitution) or the subcommand
 * itself is dynamic. Such references cannot be statically verified, so the
 * owning script is blocked fail-closed.
 */
function hasDynamicRunnerRef(body: string): boolean {
  const normalized = normalizeBody(body);
  if (/\b(?:npm|npx|pnpm|yarn|bun)\b[^;&|\n]{0,120}?\brun(?:-script)?\s+(?:\$|`)/.test(normalized)) return true;
  for (const tokens of bodySegmentTokens(body)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;
      if (/^\$[{A-Za-z_]/.test(token) && tokens.slice(i + 1).some((t) => t === "run" || t === "run-script" || t === "test")) {
        return true;
      }
      if (!RUNNER_NAMES.has(runnerBase(token))) continue;
      const j = skipFlags(tokens, i + 1);
      const sub = tokens[j];
      if (sub && (sub.startsWith("$") || sub.includes("`"))) return true;
      if (sub === "run" || sub === "run-script") {
        const cand = tokens[skipFlags(tokens, j + 1)];
        if (cand && (cand.startsWith("$") || cand.startsWith("`") || cand.includes("${"))) return true;
      }
    }
  }
  return false;
}

function isLifecycleDuplicate(name: string, present: ReadonlySet<string>): boolean {
  const base = /^(?:pre|post)(.+)$/.exec(name)?.[1];
  return base !== undefined && present.has(base);
}

interface ExpansionBudget {
  remaining: number;
}

/**
 * Return a human-readable reason if `name` is blocked directly, via a dynamic
 * runner reference, via one of its pre/post lifecycle scripts, or transitively
 * via runner references (`npm/pnpm/yarn/bun run` / `test`) in its (or a
 * lifecycle script's) body. Cycle-safe via a path-based visited set; the
 * safety cap (MAX_TRANSITIVE_DEPTH / expansion budget) fails closed: a chain
 * that cannot be fully verified within the cap blocks its parent.
 */
function blockedReasonFor(
  name: string,
  scripts: Record<string, unknown>,
  path: ReadonlySet<string>,
  depth: number,
  budget: ExpansionBudget,
): string | null {
  if (path.has(name)) return null;
  if (!(name in scripts)) {
    if (matchesBlocked(name)) {
      return `script "${name}" is blocked by E2E policy because its name matches a blocked E2E pattern ("${name}")`;
    }
    return null;
  }
  if (isDirectlyBlocked(name, scripts)) return directBlockedReason(name, scripts);
  if (hasDynamicRunnerRef(scriptBody(scripts, name))) {
    return `script "${name}" is blocked by E2E policy because it uses a dynamic runner reference (e.g. npm run $VAR) that cannot be statically verified — fail-closed`;
  }
  if (depth >= MAX_TRANSITIVE_DEPTH) {
    return `script "${name}" is blocked by E2E policy because transitive expansion exceeds ${MAX_TRANSITIVE_DEPTH} hops — fail-closed`;
  }
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    return `script "${name}" is blocked by E2E policy because transitive expansion exceeded the safety budget — fail-closed`;
  }

  const nextPath = new Set(path);
  nextPath.add(name);
  for (const prefix of ["pre", "post"] as const) {
    const lifecycle = `${prefix}${name}`;
    if (lifecycle in scripts) {
      const reason = blockedReasonFor(lifecycle, scripts, nextPath, depth + 1, budget);
      if (reason) {
        return `lifecycle script "${lifecycle}" for "${name}" is blocked: ${reason} — "${name}" is blocked because npm automatically runs its lifecycle (pre/post) scripts`;
      }
    }
  }
  for (const ref of referencedScriptNames(scriptBody(scripts, name))) {
    const reason = blockedReasonFor(ref, scripts, nextPath, depth + 1, budget);
    if (reason) {
      return `script "${name}" references blocked script "${ref}" (transitive runner run/test reference): ${reason}`;
    }
  }
  return null;
}

function freshBudget(): ExpansionBudget {
  return { remaining: MAX_EXPANSIONS };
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
      reason = blockedReasonFor(name, scriptsMap, new Set(), 0, freshBudget());
    }
    if (reason) {
      blockedEntries.push({ name, reason });
      blockedReasons[name] = reason;
    }
  }

  const safeWhitelisted = whitelistedPresent.filter(
    (name) => blockedReasonFor(name, scriptsMap, new Set(), 0, freshBudget()) === null,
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

/** pre/post scripts npm will automatically run for each selected script. */
function lifecycleScriptsFor(selected: string[], scriptsMap: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of selected) {
    for (const prefix of ["pre", "post"] as const) {
      const lifecycle = `${prefix}${name}`;
      if (lifecycle in scriptsMap && !seen.has(lifecycle)) {
        seen.add(lifecycle);
        out.push(lifecycle);
      }
    }
  }
  return out;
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
    const lifecycle = lifecycleScriptsFor(scripts, analysis.scriptsMap);
    return { scripts, blocked: [], hasPackageJson: true, ...(lifecycle.length > 0 ? { lifecycle } : {}) };
  }
  const scripts = [...analysis.safeWhitelisted];
  const lifecycle = lifecycleScriptsFor(scripts, analysis.scriptsMap);
  return {
    scripts,
    blocked: analysis.blockedEntries.map((entry) => entry.name),
    hasPackageJson: true,
    ...(lifecycle.length > 0 ? { lifecycle } : {}),
  };
}

function stripAnsi(text: string): string {
  // Unterminated CSI/OSC sequences (no final byte before EOL/EOF) are stripped
  // first (repeated after the single-ESC pass, which can merge fragments).
  const stripUnterminated = (s: string): string =>
    s
      .replace(/\u001b\][^\u0007\u001b\n]*(?=[\n\r]|$)/g, "")
      .replace(/\u001b\[[0-9;?]*[ -/]*(?=[\n\r]|$)/g, "");
  return stripUnterminated(
    stripUnterminated(text)
      .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
      .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
      .replace(/\u001b[@-Z\\-_]/g, ""),
  ).replace(/\u001b(?=[\n\r]|$)/g, "");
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

/** `cmd || true` / `cmd || exit 0` masks the real exit code — warn only (shell semantics). */
function hasMaskedExit(body: string): boolean {
  return /\|\|\s*(?:true\b|:|exit\s+0\b)/.test(body);
}

interface RunResult {
  code: number;
  out: string;
  timedOut: boolean;
  bufferExceeded: boolean;
  commandNotFound: boolean;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = SCRIPT_TIMEOUT_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: RUN_MAX_BUFFER }, (err, stdout, stderr) => {
      const out = `${stdout ?? ""}${stderr ?? ""}`;
      if (!err) {
        resolve({ code: 0, out, timedOut: false, bufferExceeded: false, commandNotFound: false });
        return;
      }
      const error = err as NodeJS.ErrnoException & { killed?: boolean };
      const bufferExceeded = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
      const commandNotFound = error.code === "ENOENT";
      const timedOut = !bufferExceeded && (error.code === "ETIMEDOUT" || error.killed === true);
      let code: number;
      if (commandNotFound) code = 127;
      else if (typeof error.code === "number") code = error.code;
      else code = 1;
      resolve({ code, out, timedOut, bufferExceeded, commandNotFound });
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
        bufferExceeded: false,
        commandNotFound: false,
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
    const { code, out, timedOut, bufferExceeded, commandNotFound } = await runNpmScript(name, targetCwd);
    const notes: string[] = [];
    if (timedOut) {
      notes.push(`timeout: command timed out after ${SCRIPT_TIMEOUT_MS / 1000}s (${SCRIPT_TIMEOUT_MS}ms)`);
    }
    if (bufferExceeded) {
      notes.push(
        `output exceeded buffer limit (maxBuffer ${RUN_MAX_BUFFER / 1024 / 1024}MB exceeded) — output truncated; command killed`,
      );
    }
    const body = scriptBody(analysis.scriptsMap, name);
    const noOp = isNoOpScript(body);
    const warnings: string[] = [];
    if (!commandNotFound) {
      if (noOp) warnings.push("warning: appears to be a no-op script");
      if (hasMaskedExit(body)) warnings.push("warning: exit code masked by ||");
    }
    const prefix = notes.length > 0 ? `${notes.join("\n")}\n` : "";
    const suffix = warnings.length > 0 ? `\n${warnings.join("\n")}` : "";
    const budget = Math.max(500, MAX_DETAIL_CHARS - prefix.length - suffix.length);
    let detail = truncateDetail(out, budget).trim();
    if (commandNotFound) {
      detail = detail
        ? `npm not found on PATH (infrastructure)\n${detail}`
        : "npm not found on PATH (infrastructure)";
    } else if (!detail) {
      detail = `(exit ${code}, no output)`;
    }
    detail = `${prefix}${detail}${suffix}`;
    const status: CheckResult["status"] =
      commandNotFound || (noOp && code === 0) ? "skipped" : code === 0 ? "passed" : "failed";
    results.push({
      name,
      command: `npm run ${name}`,
      status,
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
