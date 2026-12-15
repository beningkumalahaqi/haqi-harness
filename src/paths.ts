import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Harness root = parent of dist/ (src/ in dev). Everything harness-owned lives under it. */
export const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

/** Realpath the deepest existing ancestor of `p` and re-append the rest, so a symlinked HAQI_HOME (or parent) resolves once at load. Only ENOENT (not-yet-created components) ascends; ELOOP/ENOTDIR/EACCES fail fast with context instead of reconstructing an unusable path. */
function canonicalize(p: string): string {
  const missing: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch (err) {
      const parent = dirname(cur);
      if (parent === cur) return p;
      const code = errorCode(err);
      if (code !== "ENOENT") {
        throw new Error(`HAQI_HOME "${p}" could not be canonicalized (${code})`);
      }
      missing.push(basename(cur));
      cur = parent;
    }
  }
}

function resolveDataRoot(): string {
  const raw = process.env.HAQI_HOME?.trim();
  if (!raw) return HARNESS_ROOT;
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  const canonical = canonicalize(resolve(expanded));
  try {
    if (!statSync(canonical).isDirectory()) {
      throw new Error(`HAQI_HOME is not a directory: ${canonical}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("HAQI_HOME is not a directory")) throw err;
    const code = errorCode(err);
    if (code !== "ENOENT") {
      throw new Error(`HAQI_HOME "${canonical}" could not be accessed (${code})`);
    }
    // ENOENT: does not exist yet; ensureDirs() creates it later.
  }
  return canonical;
}

/**
 * Data root for mutable state. If HAQI_HOME is set (trimmed; "~"/"~/" expand
 * via homedir(); absolute, or relative to cwd) it overrides the harness root
 * for state/logs/.pi-agent only; skills/agents/workflows (and `root`) stay
 * under the real HARNESS_ROOT. Whitespace-only/empty HAQI_HOME is ignored.
 * Evaluated once at module load, so HAQI_HOME must be set before importing.
 */
export const DATA_ROOT = resolveDataRoot();

export const PATHS = {
  root: HARNESS_ROOT,
  dataRoot: DATA_ROOT,
  agentsDir: join(HARNESS_ROOT, "agents"),
  skillsDir: join(HARNESS_ROOT, "skills"),
  workflowsDir: join(HARNESS_ROOT, "workflows"),
  stateDir: join(DATA_ROOT, "state"),
  logsDir: join(DATA_ROOT, "logs"),
  /** Isolated Pi agent dir (PI_CODING_AGENT_DIR equivalent for the SDK). */
  agentDir: join(DATA_ROOT, ".pi-agent"),
  sessionsDir: join(DATA_ROOT, ".pi-agent", "sessions"),
  authPath: join(DATA_ROOT, ".pi-agent", "auth.json"),
  modelsPath: join(DATA_ROOT, ".pi-agent", "models.json"),
  workflowState: join(DATA_ROOT, "state", "workflow.json"),
} as const;

export function ensureDirs(): void {
  for (const d of [PATHS.stateDir, PATHS.logsDir, PATHS.agentDir, PATHS.sessionsDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

/**
 * Only these keys may be loaded from .env. Everything else is ignored, so a
 * hostile or careless .env cannot inject PI_CODING_AGENT_DIR, NODE_OPTIONS,
 * LD_PRELOAD, AWS_* etc. into the process. HAQI_BROWSER_CMD and HAQI_HOME
 * are additionally denylisted: the former is a command to execute, the
 * latter selects this process's data root (already evaluated at import, so
 * a .env value could otherwise redirect child processes' state/auth).
 * Both must come from the real environment, never from .env.
 * HAQI_BROWSER_URL is allowed via the HAQI_ prefix.
 */
const DOTENV_ALLOWLIST =
  /^(HAQI_[A-Z0-9_]+|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OPENROUTER_API_KEY|GROQ_API_KEY|XAI_API_KEY|HTTP_PROXY|HTTPS_PROXY)$/;
const DOTENV_DENYLIST = new Set(["HAQI_BROWSER_CMD", "HAQI_HOME"]);

/**
 * Load KEY=VALUE pairs from <harness>/.env into process.env without overriding
 * real env. Never log values. Duplicate keys: last successfully-parsed value
 * wins (standard dotenv). Single- and double-quoted values may span lines
 * (continuation lines consumed until the closing quote, never re-parsed as
 * keys); a quote that never closes rejects the entry entirely. An unreadable
 * .env (e.g. a directory) is warned about and skipped. Real-environment
 * values always take precedence.
 */
export function loadDotEnv(): void {
  const file = join(HARNESS_ROOT, ".env");
  if (!existsSync(file)) return;
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch (err) {
    console.error(`[paths] skipping unreadable .env at ${file} (${errorCode(err)})`);
    return;
  }
  const lines = content.split(/\r?\n/);
  const parsed = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const key = m[1];
    if (key === undefined) continue;
    if (!DOTENV_ALLOWLIST.test(key) || DOTENV_DENYLIST.has(key)) continue;
    let v = m[2] ?? "";
    if (v.startsWith('"')) {
      // Double-quoted: take up to the closing quote (ignoring any trailing
      // inline comment) and unescape \" and \\. Consume following lines
      // until the quote closes; unterminated -> skip the entry.
      let qm = v.match(/^"((?:\\.|[^"\\])*)"/);
      while (!qm && i + 1 < lines.length) {
        i++;
        const next = lines[i];
        if (next === undefined) break;
        v += "\n" + next;
        qm = v.match(/^"((?:\\.|[^"\\])*)"/);
      }
      if (!qm) continue;
      v = (qm[1] ?? "").replace(/\\(["\\])/g, "$1");
    } else if (v.startsWith("'")) {
      // Single-quoted: like double-quoted, consume following lines until the
      // closing quote; continuation lines are value content, never re-parsed
      // as KEY=VALUE entries. Unterminated at EOF -> warn and skip the entry.
      let qm = v.match(/^'([^']*)'/);
      while (!qm && i + 1 < lines.length) {
        i++;
        const next = lines[i];
        if (next === undefined) break;
        v += "\n" + next;
        qm = v.match(/^'([^']*)'/);
      }
      if (!qm) {
        console.error(`[paths] skipping unterminated single-quoted value for ${key} in .env`);
        continue;
      }
      v = qm[1] ?? "";
    } else {
      // Unquoted: strip an inline comment (` # ...`, or a value that is only a comment).
      v = v.replace(/(?:^|\s+)#.*$/, "").trim();
    }
    parsed.set(key, v);
  }
  for (const [key, v] of parsed) {
    if (v && process.env[key] === undefined) process.env[key] = v;
  }
}

/** Target project the specialist works on. Default: cwd where the CLI was invoked. */
export function resolveTargetCwd(explicit?: string): string {
  const resolved = resolve(explicit ?? process.cwd());
  let isDir: boolean;
  try {
    isDir = statSync(resolved).isDirectory();
  } catch (err) {
    throw new Error(`Target cwd '${resolved}' does not exist or could not be resolved (${errorCode(err)})`);
  }
  if (!isDir) throw new Error(`Target cwd is not a directory: ${resolved}`);
  try {
    return realpathSync(resolved);
  } catch (err) {
    throw new Error(`Target cwd '${resolved}' could not be resolved (${errorCode(err)})`);
  }
}
