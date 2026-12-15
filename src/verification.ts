import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { existsSync as fsExists, readFileSync as fsRead, realpathSync as fsRealpath } from "node:fs";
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
  /** Directory containing the discovered package.json (targetCwd or an ancestor up to the git root, inclusive). */
  rootDir?: string;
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
    // Whitespace expansions the shell would word-split become real spaces BEFORE
    // generic unescaping (which would mangle `$'\t'` into `$t`): `${IFS}`/`$IFS`
    // and ANSI-C whitespace forms (`$'\t'`, `$'\x09'`, `$' '`, …).
    .replace(/\$\{IFS\}|\$IFS(?![A-Za-z0-9_])/g, " ")
    .replace(/\$'(?:\\t|\\n|\\r|\\s|\\x09|\\x0a|\\x0d|\\x20| )'/g, " ")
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

const RUNNER_NAMES = new Set(["npm", "npx", "pnpm", "yarn", "bun", "bunx"]);
/** Workspace selectors (`--filter`, singular `--workspace`): the invocation runs in another package, so a local-script trace cannot verify it — fail-closed. Plural `--workspaces`/`--workspace-root` are booleans, not selectors. */
const WORKSPACE_SELECTORS = new Set(["--filter", "--workspace"]);
/** Where in an invocation flags are being scanned: before the subcommand, between `run` and the script, or between an exec-family subcommand and its binary target. */
type FlagContext = "pre" | "afterRun" | "exec";

interface FlagTable {
  valueLong: Set<string>;
  boolLong: Set<string>;
  /** Bool flags that also accept (and consume) a following bare `true`/`false` token, e.g. npm `--color false run x`. */
  optBoolLong: Set<string>;
  valueShort: Set<string>;
  boolShort: Set<string>;
}

function flagTable(
  valueLong: string[],
  boolLong: string[],
  optBoolLong: string[],
  valueShort: string[],
  boolShort: string[],
): FlagTable {
  return {
    valueLong: new Set(valueLong),
    boolLong: new Set(boolLong),
    optBoolLong: new Set(optBoolLong),
    valueShort: new Set(valueShort),
    boolShort: new Set(boolShort),
  };
}

// Per-runner arity differs (npm `-p` is bool `--package-lock-only`; pnpm/bun `-p`/`--package` take a value only in exec/dlx context, applied in flagTableFor). `--silent` is pure bool everywhere tested; the npm opt-bool list is the set observed to consume a following `true`/`false`.
const FLAG_TABLES: Record<string, FlagTable> = {
  npm: flagTable(
    ["--prefix", "--script-shell", "--registry", "--loglevel", "--cache", "--userconfig", "--location", "--workspace"],
    ["--silent", "--package-lock-only"],
    ["--color", "--use-color", "--workspaces", "--ignore-scripts", "--foreground-scripts", "--if-present", "--yes", "--prod", "--dev", "--prefer-offline", "--frozen-lockfile", "--global", "--recursive", "--stream", "--parallel"],
    ["l"],
    ["s", "w", "i", "y", "g", "p", "f"],
  ),
  npx: flagTable(
    ["--prefix", "--script-shell", "--registry", "--loglevel", "--cache", "--userconfig", "--location", "--workspace"],
    ["--silent", "--package-lock-only"],
    ["--color", "--use-color", "--workspaces", "--ignore-scripts", "--foreground-scripts", "--if-present", "--yes", "--prod", "--dev", "--prefer-offline", "--frozen-lockfile", "--global", "--recursive", "--stream", "--parallel"],
    ["l"],
    ["s", "w", "i", "y", "g", "p", "f"],
  ),
  pnpm: flagTable(
    ["--filter", "--dir", "--cwd", "--store-dir", "--global-dir", "--config-dir", "--workspace-concurrency", "--reporter", "--registry"],
    ["--silent", "--ignore-scripts", "--if-present", "--yes", "--recursive", "--stream", "--parallel", "--workspace-root", "--prefer-offline", "--frozen-lockfile", "--prod", "--dev", "--global", "--foreground-scripts"],
    ["--color", "--use-color"],
    ["C"],
    ["r", "w", "g", "y", "s", "D", "P"],
  ),
  yarn: flagTable(
    ["--cwd", "--registry"],
    ["--silent", "--ignore-scripts", "--yes", "--prod", "--dev", "--prefer-offline", "--frozen-lockfile", "--global"],
    ["--color", "--use-color"],
    ["C"],
    ["s", "g", "y"],
  ),
  bun: flagTable(
    ["--cwd", "--dir", "--registry"],
    ["--silent", "--ignore-scripts", "--global", "--recursive"],
    ["--color", "--use-color"],
    ["C"],
    ["s", "g", "y"],
  ),
  bunx: flagTable(
    ["--cwd", "--dir", "--registry"],
    ["--silent", "--ignore-scripts", "--global", "--recursive"],
    ["--color", "--use-color"],
    ["C"],
    ["s", "g", "y"],
  ),
};

function flagTableFor(runner: string, context: FlagContext): FlagTable {
  const base = FLAG_TABLES[runner] ?? FLAG_TABLES.npm!;
  if (context !== "exec") return base;
  // Exec context (`npm exec`, `pnpm dlx`, `bunx`, ...): `--package`/`-p` take a value for every runner.
  return {
    ...base,
    valueLong: new Set([...base.valueLong, "--package"]),
    valueShort: new Set([...base.valueShort, "p"]),
    boolShort: new Set([...base.boolShort].filter((c) => c !== "p")),
  };
}
/** Subcommands that implicitly run the same-named script. */
const ALIAS_SCRIPT_SUBS = new Set(["start", "stop", "restart"]);
/** Subcommands that execute an external/local binary target rather than a script. */
const EXEC_SUBS = new Set(["exec", "dlx", "x"]);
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

interface FlagScan {
  index: number;
  /** True when an unclassifiable `--xxx` space-form flag was seen before the positional token: it may have consumed the next token as its value, so the invocation cannot be statically verified — fail-closed. `--flag=value` forms are always safe to skip. */
  unverifiable: boolean;
}

/** Parse a single-dash bundle char-wise: a value short consumes the rest of the token (attached value) or, if last, the next token; an unknown char is unverifiable (fail-closed). */
function scanShortBundle(flag: string, table: FlagTable): { consumesNext: boolean; unverifiable: boolean } {
  const chars = flag.slice(1).split("");
  for (let k = 0; k < chars.length; k += 1) {
    const ch = chars[k]!;
    if (table.valueShort.has(ch)) {
      return { consumesNext: k === chars.length - 1, unverifiable: false };
    }
    if (!table.boolShort.has(ch)) return { consumesNext: false, unverifiable: true };
  }
  return { consumesNext: false, unverifiable: false };
}

/**
 * Scan flag tokens starting at `i` for `runner` in `context`; known value-flags consume their value too. Stops at the first positional token (or just past a `--` separator). Unclassifiable space-form flags mark the scan unverifiable without consuming the next token (the following positional still becomes the scan index, but the owner is blocked fail-closed).
 */
function scanFlags(tokens: string[], i: number, runner: string, context: FlagContext, scripts: Record<string, unknown> = {}): FlagScan {
  // npm parses its own flags anywhere before the script name in `npm run [--flags] <script>`, ignoring unknown ones, so an unknown flag there does not consume the script token when that token names a local script.
  if (runner === "npm" && context === "afterRun") return scanNpmAfterRunFlags(tokens, i, scripts);
  const table = flagTableFor(runner, context);
  let j = i;
  let unverifiable = false;
  while (j < tokens.length) {
    const flag = tokens[j];
    if (!flag || !flag.startsWith("-") || flag === "-") break;
    if (flag === "--") {
      j += 1;
      break;
    }
    const name = flag.split("=")[0]!;
    if (WORKSPACE_SELECTORS.has(name)) unverifiable = true;
    if (flag.includes("=")) {
      j += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(flag) && !flag.startsWith("--")) {
      const bundle = scanShortBundle(flag, table);
      unverifiable = unverifiable || bundle.unverifiable;
      j += bundle.consumesNext && j + 1 < tokens.length ? 2 : 1;
      continue;
    }
    if (table.valueLong.has(flag)) {
      j += 1;
      if (j < tokens.length) j += 1;
      continue;
    }
    if (table.optBoolLong.has(flag)) {
      j += 1;
      if (tokens[j] === "true" || tokens[j] === "false") j += 1;
      continue;
    }
    if (table.boolLong.has(flag) || /^--no-[A-Za-z]/.test(flag)) {
      j += 1;
      continue;
    }
    unverifiable = true;
    j += 1;
  }
  return { index: j, unverifiable };
}

/** After-`run` flag scan for npm only (see scanFlags note): known flags parse per the npm table; an unknown space-form flag is skipped without consuming the next token, which is then preferred as the script target when it names a local script — otherwise the scan is unverifiable. */
function scanNpmAfterRunFlags(tokens: string[], i: number, scripts: Record<string, unknown>): FlagScan {
  const table = flagTableFor("npm", "afterRun");
  let j = i;
  let unverifiable = false;
  while (j < tokens.length) {
    const flag = tokens[j];
    if (!flag || !flag.startsWith("-") || flag === "-") break;
    if (flag === "--") {
      j += 1;
      break;
    }
    const name = flag.split("=")[0]!;
    if (WORKSPACE_SELECTORS.has(name)) unverifiable = true;
    if (flag.includes("=")) {
      j += 1;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(flag) && !flag.startsWith("--")) {
      const bundle = scanShortBundle(flag, table);
      unverifiable = unverifiable || bundle.unverifiable;
      j += bundle.consumesNext && j + 1 < tokens.length ? 2 : 1;
      continue;
    }
    if (table.valueLong.has(flag)) {
      j += 1;
      if (j < tokens.length) j += 1;
      continue;
    }
    if (table.optBoolLong.has(flag)) {
      j += 1;
      if (tokens[j] === "true" || tokens[j] === "false") j += 1;
      continue;
    }
    if (table.boolLong.has(flag) || /^--no-[A-Za-z]/.test(flag)) {
      j += 1;
      continue;
    }
    // Unknown `--xxx`: do not consume the next token; it is the script target iff it names a local script, else unverifiable.
    const next = tokens[j + 1];
    const nextClean = next ? cleanRefToken(next) : undefined;
    if (!(nextClean && nextClean in scripts)) unverifiable = true;
    j += 1;
  }
  return { index: j, unverifiable };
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

type InvocationKind = "script" | "exec" | "bare";

interface RunnerInvocation {
  kind: InvocationKind;
  target: string | undefined;
  /** Unclassifiable flag(s) before the subcommand/script token — invocation cannot be statically verified (fail-closed). */
  unverifiable: boolean;
  /** A `$`/backtick expansion inside the runner area (runner token .. target token, inclusive). */
  hasExpansion: boolean;
}

/** Parse every runner invocation in `body` (one segment at a time) into kind + raw target token. */
function runnerInvocations(body: string, scripts: Record<string, unknown> = {}): RunnerInvocation[] {
  const out: RunnerInvocation[] = [];
  for (const tokens of bodySegmentTokens(body)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;
      const base = runnerBase(token);
      if (!RUNNER_NAMES.has(base)) continue;
      let unverifiable = false;
      let kind: InvocationKind = "bare";
      let target: string | undefined;
      let end = i;
      if (base === "npx" || base === "bunx") {
        const scan = scanFlags(tokens, i + 1, base, "exec", scripts);
        unverifiable = scan.unverifiable;
        kind = "exec";
        target = tokens[scan.index];
        end = scan.index;
      } else {
        const scan = scanFlags(tokens, i + 1, base, "pre", scripts);
        unverifiable = scan.unverifiable;
        const sub = tokens[scan.index];
        end = scan.index;
        if (!sub) {
          // Runner with no subcommand token (e.g. bare `npm`): nothing to reference.
        } else if (sub === "test" || sub === "t") {
          // Workspace-qualified alias runs (`npm --workspace=pkg test`) are already unverifiable via the selector scan.
          target = "test";
        } else if (ALIAS_SCRIPT_SUBS.has(sub)) {
          target = sub;
        } else if (sub === "run" || sub === "run-script") {
          const after = scanFlags(tokens, scan.index + 1, base, "afterRun", scripts);
          unverifiable = unverifiable || after.unverifiable;
          kind = "script";
          target = tokens[after.index];
          end = after.index;
        } else if (EXEC_SUBS.has(sub)) {
          const after = scanFlags(tokens, scan.index + 1, base, "exec", scripts);
          unverifiable = unverifiable || after.unverifiable;
          kind = "exec";
          target = tokens[after.index];
          end = after.index;
        } else if (base === "yarn" && (sub === "workspace" || sub === "workspaces")) {
          // `yarn workspace <pkg> run <script>` / `yarn workspaces foreach run <script>` execute in other packages; a local trace cannot verify them — fail-closed.
          unverifiable = true;
        } else if (base === "yarn" && !YARN_BUILTINS.has(sub)) {
          target = sub;
        }
      }
      const last = Math.max(i, Math.min(end, tokens.length - 1));
      const hasExpansion = tokens.slice(i, last + 1).some((t) => t.includes("$") || t.includes("`"));
      out.push({ kind, target, unverifiable, hasExpansion });
    }
  }
  return out;
}

function referencedScriptNames(body: string, scripts: Record<string, unknown> = {}): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const add = (name: string | undefined): void => {
    if (name && !seen.has(name)) {
      seen.add(name);
      refs.push(name);
    }
  };
  for (const inv of runnerInvocations(body, scripts)) {
    if (!inv.target) continue;
    if (inv.kind === "exec") {
      // exec-family (`npm exec|x`, `pnpm dlx`, `yarn exec`, `bunx <name>`, `npx <name>`) runs a
      // binary/package, not a script. Fail-closed only when the target name matches a blocked
      // pattern or names a local script (whose own body is then checked transitively).
      const cleaned = cleanRefToken(inv.target);
      if (cleaned && (matchesBlocked(cleaned) || cleaned in scripts)) {
        add(cleaned);
      } else if (!cleaned && matchesBlocked(inv.target)) {
        add(inv.target.replace(/^[()]+/, "").replace(/[()]+$/, ""));
      }
    } else {
      add(cleanRefToken(inv.target));
    }
  }
  return refs;
}

/**
 * True when a runner invocation cannot be statically verified: its target script is
 * computed dynamically (`npm run $S`, `npm run brow$SE`, backticks), the subcommand/runner
 * itself is dynamic, or an unclassifiable `--xxx` space-form flag appears before the
 * subcommand/script token (it may consume the next token as its value — e.g.
 * `pnpm --filter pkg run x`, `npm --script-shell /bin/sh run x`). Fail-closed: the
 * owning script is blocked.
 */
function hasDynamicRunnerRef(body: string, scripts: Record<string, unknown> = {}): boolean {
  for (const inv of runnerInvocations(body, scripts)) {
    if (inv.unverifiable || inv.hasExpansion) return true;
  }
  for (const tokens of bodySegmentTokens(body)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token || (!token.includes("$") && !token.includes("`"))) continue;
      // Runner name mangled by an embedded expansion (`npm$FOO run x`, `$npm run x`):
      // removing the expansion leaves a known runner.
      const deDollared = token.replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*/g, "").replace(/[$`]/g, "");
      if (RUNNER_NAMES.has(runnerBase(deDollared))) return true;
      // Dynamic command in command position ahead of a runner subcommand (`$CMD run x`).
      if (
        /^\$[{A-Za-z_]/.test(token) &&
        tokens
          .slice(i + 1)
          .some((t) => t === "run" || t === "run-script" || t === "test" || t === "t" || ALIAS_SCRIPT_SUBS.has(t) || EXEC_SUBS.has(t))
      ) {
        return true;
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

/** Proven-clean memo: `name` was fully explored (no shortcut) at `depth` and found clean. Reusable at any depth <= the recorded proof depth (more remaining chain budget). This makes shared subgraphs (diamonds) linear instead of exponential; a script is clean iff its body is clean and every (transitive) ref/lifecycle is clean, so clean results are path-independent modulo the depth cap. */
interface CleanMemoEntry {
  depth: number;
}
type CleanMemo = Map<string, CleanMemoEntry>;

interface BlockedOutcome {
  reason: string | null;
  /** True when the exploration relied on a cycle shortcut (revisiting an ancestor) — such results are path-dependent and must not be memoized as clean. */
  shortcutUsed: boolean;
}

/**
 * Return a human-readable reason if `name` is blocked directly, via a dynamic/
 * unverifiable runner reference, via one of its pre/post lifecycle scripts, or
 * transitively via runner references (`npm/pnpm/yarn/bun run` / `test` / implicit
 * aliases / exec targets) in its (or a lifecycle script's) body. A reference back
 * to an ancestor on the current path is a cycle: the real runner would recurse
 * forever, so it blocks fail-closed instead of shortcutting clean. Clean results
 * are memoized; the safety cap
 * (MAX_TRANSITIVE_DEPTH / expansion budget) fails closed: a chain that cannot be
 * fully verified within the cap blocks its parent.
 */
function blockedReasonFor(
  name: string,
  scripts: Record<string, unknown>,
  path: ReadonlySet<string>,
  depth: number,
  budget: ExpansionBudget,
  memo: CleanMemo,
): BlockedOutcome {
  if (path.has(name)) {
    return {
      reason: `script "${name}" is blocked by E2E policy because it is part of a cyclic runner-reference chain (a script reachable from itself would recurse forever under the real runner) — fail-closed`,
      shortcutUsed: true,
    };
  }
  if (!(name in scripts)) {
    if (matchesBlocked(name)) {
      return {
        reason: `script "${name}" is blocked by E2E policy because its name matches a blocked E2E pattern ("${name}")`,
        shortcutUsed: false,
      };
    }
    return { reason: null, shortcutUsed: false };
  }
  if (isDirectlyBlocked(name, scripts)) return { reason: directBlockedReason(name, scripts), shortcutUsed: false };
  if (hasDynamicRunnerRef(scriptBody(scripts, name), scripts)) {
    return {
      reason: `script "${name}" is blocked by E2E policy because it uses a dynamic or unverifiable runner reference (e.g. npm run $VAR, or an unknown space-form flag) that cannot be statically verified — fail-closed`,
      shortcutUsed: false,
    };
  }
  const proven = memo.get(name);
  if (proven && depth <= proven.depth) return { reason: null, shortcutUsed: false };
  if (depth >= MAX_TRANSITIVE_DEPTH) {
    return {
      reason: `script "${name}" is blocked by E2E policy because transitive expansion exceeds ${MAX_TRANSITIVE_DEPTH} hops — fail-closed`,
      shortcutUsed: false,
    };
  }
  budget.remaining -= 1;
  if (budget.remaining < 0) {
    return {
      reason: `script "${name}" is blocked by E2E policy because transitive expansion exceeded the safety budget — fail-closed`,
      shortcutUsed: false,
    };
  }

  let shortcutUsed = false;
  const nextPath = new Set(path);
  nextPath.add(name);
  for (const prefix of ["pre", "post"] as const) {
    const lifecycle = `${prefix}${name}`;
    if (lifecycle in scripts) {
      const out = blockedReasonFor(lifecycle, scripts, nextPath, depth + 1, budget, memo);
      shortcutUsed = shortcutUsed || out.shortcutUsed;
      if (out.reason) {
        return {
          reason: `lifecycle script "${lifecycle}" for "${name}" is blocked: ${out.reason} — "${name}" is blocked because npm automatically runs its lifecycle (pre/post) scripts`,
          shortcutUsed,
        };
      }
    }
  }
  for (const ref of referencedScriptNames(scriptBody(scripts, name), scripts)) {
    const out = blockedReasonFor(ref, scripts, nextPath, depth + 1, budget, memo);
    shortcutUsed = shortcutUsed || out.shortcutUsed;
    if (out.reason) {
      return {
        reason: `script "${name}" references blocked script "${ref}" (transitive runner run/test reference): ${out.reason}`,
        shortcutUsed,
      };
    }
  }
  if (!shortcutUsed) memo.set(name, { depth });
  return { reason: null, shortcutUsed };
}

function freshBudget(): ExpansionBudget {
  return { remaining: MAX_EXPANSIONS };
}

interface BlockedEntry {
  name: string;
  reason: string;
}

/**
 * Search upward from `targetCwd` for a package.json: ascend parent directories
 * until one is found, a git-root boundary is crossed (a directory containing
 * `.git`, file or dir — that directory itself is still checked, inclusive), or
 * the filesystem root is reached. Returns the directory containing package.json,
 * or null when none is found up to the boundary.
 */
function findPackageRoot(targetCwd: string): string | null {
  // Canonicalize first: ascending lexically from a symlinked path would cross the git-root boundary into unrelated parents.
  let dir: string;
  try {
    dir = fsRealpath(resolve(targetCwd));
  } catch {
    dir = resolve(targetCwd);
  }
  for (;;) {
    if (fsExists(join(dir, "package.json"))) return dir;
    if (fsExists(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

interface CheckAnalysis {
  hasPackageJson: boolean;
  /** Directory containing the discovered package.json, or null when none was found. */
  rootDir: string | null;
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
    rootDir: null,
    parseError: false,
    scriptsMap: {},
    present: [],
    whitelistedPresent: [],
    safeWhitelisted: [],
    runnableBlocked: [],
    blockedEntries: [],
    blockedReasons: {},
  };
  const rootDir = findPackageRoot(targetCwd);
  if (!rootDir) return empty;
  const pkgPath = join(rootDir, "package.json");
  let scriptsMap: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fsRead(pkgPath, "utf8")) as { scripts?: unknown };
    if (parsed.scripts !== null && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) {
      scriptsMap = parsed.scripts as Record<string, unknown>;
    }
  } catch {
    return { ...empty, hasPackageJson: true, rootDir, parseError: true };
  }

  const present = Object.keys(scriptsMap);
  const presentSet = new Set(present);
  const whitelistedPresent = VERIFIABLE_SCRIPTS.filter((n) => n in scriptsMap) as unknown as string[];
  const whitelistedSet = new Set(whitelistedPresent);

  const runnableBlocked = present.filter(
    (n) => isDirectlyBlocked(n, scriptsMap) && !isLifecycleDuplicate(n, presentSet),
  );

  const memo: CleanMemo = new Map();
  const blockedEntries: BlockedEntry[] = [];
  const blockedReasons: Record<string, string> = {};
  for (const name of present) {
    let reason: string | null = null;
    if (isDirectlyBlocked(name, scriptsMap)) {
      reason = directBlockedReason(name, scriptsMap);
    } else if (whitelistedSet.has(name)) {
      reason = blockedReasonFor(name, scriptsMap, new Set(), 0, freshBudget(), memo).reason;
    }
    if (reason) {
      blockedEntries.push({ name, reason });
      blockedReasons[name] = reason;
    }
  }

  const safeWhitelisted = whitelistedPresent.filter(
    (name) => blockedReasonFor(name, scriptsMap, new Set(), 0, freshBudget(), memo).reason === null,
  );

  return {
    hasPackageJson: true,
    rootDir,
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

/**
 * pre/post scripts npm will automatically run for each selected script, plus the
 * pre/post scripts of scripts transitively referenced from them (walking runner
 * refs — and lifecycle bodies' refs — up to MAX_TRANSITIVE_DEPTH, cycle-safe).
 * Those transitive lifecycle scripts really do run when the reference executes.
 */
function lifecycleScriptsFor(selected: string[], scriptsMap: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seenLifecycle = new Set<string>();
  const visited = new Set<string>();
  const queue: { name: string; depth: number }[] = selected
    .filter((n) => n in scriptsMap)
    .map((name) => ({ name, depth: 0 }));
  for (let head = 0; head < queue.length; head += 1) {
    const { name, depth } = queue[head] as { name: string; depth: number };
    if (visited.has(name)) continue;
    visited.add(name);
    const enqueue = (ref: string): void => {
      if (ref in scriptsMap && !visited.has(ref) && depth + 1 <= MAX_TRANSITIVE_DEPTH) {
        queue.push({ name: ref, depth: depth + 1 });
      }
    };
    for (const prefix of ["pre", "post"] as const) {
      const lifecycle = `${prefix}${name}`;
      if (lifecycle in scriptsMap) {
        if (!seenLifecycle.has(lifecycle)) {
          seenLifecycle.add(lifecycle);
          out.push(lifecycle);
        }
        enqueue(lifecycle);
      }
    }
    for (const ref of referencedScriptNames(scriptBody(scriptsMap, name), scriptsMap)) enqueue(ref);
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
    return {
      scripts,
      blocked: [],
      hasPackageJson: true,
      ...(analysis.rootDir ? { rootDir: analysis.rootDir } : {}),
      ...(lifecycle.length > 0 ? { lifecycle } : {}),
    };
  }
  const scripts = [...analysis.safeWhitelisted];
  const lifecycle = lifecycleScriptsFor(scripts, analysis.scriptsMap);
  return {
    scripts,
    blocked: analysis.blockedEntries.map((entry) => entry.name),
    hasPackageJson: true,
    ...(analysis.rootDir ? { rootDir: analysis.rootDir } : {}),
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

/** Split a script body on `&&`/`||`/`;`/newlines outside quotes (simple single/double-quote state machine, backslash escapes respected outside single quotes). */
function splitShellSegments(body: string): string[] {
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === "\\" && !inSingle && i + 1 < body.length) {
      current += ch + body[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      if ((ch === "&" && body[i + 1] === "&") || (ch === "|" && body[i + 1] === "|")) {
        segments.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === ";" || ch === "\n") {
        segments.push(current);
        current = "";
        if (ch === "\n" && body[i + 1] === "\r") i += 1;
        continue;
      }
      if (ch === "\r" && body[i + 1] === "\n") {
        segments.push(current);
        current = "";
        i += 1;
        continue;
      }
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** True when the segment contains a `>` redirection or `|` pipe outside quotes. */
function hasUnquotedPipeOrRedirect(segment: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (ch === "\\" && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && (ch === ">" || ch === "|")) return true;
  }
  return false;
}

function isNoOpScript(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return true;
  const segments = splitShellSegments(trimmed);
  if (segments.length === 0) return true;
  // Pure-noop only when EVERY segment is a bare `true`/`:`/`echo …`/`exit 0` with no
  // expansion at all: any `$` or backtick (command/variable substitution, e.g.
  // `: $(touch X)`, `echo $HOME` expansion-bearing) can execute/side-effect, so such
  // a segment is never noop-classified — it falls through to status-by-exit-code.
  // A segment with a redirection (`>`) or pipe (`|`) also has side effects
  // (`echo x > f`, `echo x | tee f`, `: > f`) and is never noop-classified.
  return segments.every(
    (segment) =>
      !segment.includes("$") &&
      !segment.includes("`") &&
      !hasUnquotedPipeOrRedirect(segment) &&
      /^(?:true(?:\s.*)?|:(?:\s.*)?|echo(?:\s.*)?|exit\s+0)$/s.test(segment),
  );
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
 * Run relevant checks for the target project. Inspects package.json first (searching
 * upward from targetCwd to the git-root boundary; scripts run with cwd = its dir);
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

  const runCwd = analysis.rootDir ?? targetCwd;
  for (const name of toRun) {
    const { code, out, timedOut, bufferExceeded, commandNotFound } = await runNpmScript(name, runCwd);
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
