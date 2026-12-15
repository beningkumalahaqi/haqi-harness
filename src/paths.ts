import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Harness root = parent of dist/ (src/ in dev). Everything harness-owned lives under it. */
export const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Data root for mutable state. If HAQI_HOME is set (absolute, or relative to
 * cwd) it overrides the harness root for state/logs/.pi-agent only;
 * skills/agents/workflows (and `root`) stay under the real HARNESS_ROOT.
 * Evaluated once at module load, so HAQI_HOME must be set before importing.
 */
export const DATA_ROOT = process.env.HAQI_HOME ? resolve(process.env.HAQI_HOME) : HARNESS_ROOT;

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
 * LD_PRELOAD, AWS_* etc. into the process. HAQI_BROWSER_CMD is additionally
 * excluded: it is a command to execute, so it must come from the real
 * environment (the browser agent validates it), never from .env.
 * HAQI_BROWSER_URL is allowed via the HAQI_ prefix.
 */
const DOTENV_ALLOWLIST =
  /^(HAQI_[A-Z_]+|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OPENROUTER_API_KEY|GROQ_API_KEY|XAI_API_KEY|HTTP_PROXY|HTTPS_PROXY)$/;

/** Load KEY=VALUE pairs from <harness>/.env into process.env without overriding real env. Never log values. */
export function loadDotEnv(): void {
  const file = join(HARNESS_ROOT, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const key = m[1];
    if (!DOTENV_ALLOWLIST.test(key)) continue;
    // Must come from the real environment, not .env (see allowlist note above).
    if (key === "HAQI_BROWSER_CMD") continue;
    let v = m[2] ?? "";
    if (v.startsWith('"')) {
      // Double-quoted: take up to the closing quote (ignoring any trailing
      // inline comment) and unescape \" and \\.
      const qm = v.match(/^"((?:\\.|[^"\\])*)"/);
      v = qm ? qm[1].replace(/\\(["\\])/g, "$1") : v;
    } else if (v.startsWith("'")) {
      const qm = v.match(/^'([^']*)'/);
      v = qm ? qm[1] : v;
    } else {
      // Unquoted: strip an inline comment (` # ...`, or a value that is only a comment).
      v = v.replace(/(?:^|\s+)#.*$/, "").trim();
    }
    if (v && process.env[key] === undefined) process.env[key] = v;
  }
}

/** Target project the specialist works on. Default: cwd where the CLI was invoked. */
export function resolveTargetCwd(explicit?: string): string {
  const resolved = resolve(explicit ?? process.cwd());
  let isDir: boolean;
  try {
    isDir = statSync(resolved).isDirectory();
  } catch {
    throw new Error(`Target cwd does not exist: ${resolved}`);
  }
  if (!isDir) throw new Error(`Target cwd is not a directory: ${resolved}`);
  return realpathSync(resolved);
}
