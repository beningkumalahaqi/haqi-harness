import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Harness root = parent of dist/ (src/ in dev). Everything harness-owned lives under it. */
export const HARNESS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const PATHS = {
  root: HARNESS_ROOT,
  agentsDir: join(HARNESS_ROOT, "agents"),
  skillsDir: join(HARNESS_ROOT, "skills"),
  workflowsDir: join(HARNESS_ROOT, "workflows"),
  stateDir: join(HARNESS_ROOT, "state"),
  logsDir: join(HARNESS_ROOT, "logs"),
  /** Isolated Pi agent dir (PI_CODING_AGENT_DIR equivalent for the SDK). */
  agentDir: join(HARNESS_ROOT, ".pi-agent"),
  sessionsDir: join(HARNESS_ROOT, ".pi-agent", "sessions"),
  authPath: join(HARNESS_ROOT, ".pi-agent", "auth.json"),
  modelsPath: join(HARNESS_ROOT, ".pi-agent", "models.json"),
  workflowState: join(HARNESS_ROOT, "state", "workflow.json"),
} as const;

export function ensureDirs(): void {
  for (const d of [PATHS.stateDir, PATHS.logsDir, PATHS.agentDir, PATHS.sessionsDir]) {
    mkdirSync(d, { recursive: true });
  }
}

/** Load KEY=VALUE pairs from <harness>/.env into process.env without overriding real env. Never log values. */
export function loadDotEnv(): void {
  const file = join(HARNESS_ROOT, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2] ?? "";
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v && process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

/** Target project the specialist works on. Default: cwd where the CLI was invoked. */
export function resolveTargetCwd(explicit?: string): string {
  const cwd = explicit ?? process.cwd();
  return cwd;
}
