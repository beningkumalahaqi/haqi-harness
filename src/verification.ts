import { execFile } from "node:child_process";
import { join } from "node:path";
import { existsSync as fsExists, readFileSync as fsRead } from "node:fs";
import type { CheckResult } from "./workflow-state.js";

/** Whitelist of npm scripts the harness will auto-run. Playwright/E2E are never auto-run. */
export const VERIFIABLE_SCRIPTS = ["test", "typecheck", "lint", "build", "check"] as const;
const BLOCKED_RE = /(playwright|e2e|cypress|testcafe|wdio)/i;

export interface DiscoveredChecks {
  scripts: string[];
  blocked: string[];
  hasPackageJson: boolean;
}

export function discoverChecks(targetCwd: string, allowE2e = false): DiscoveredChecks {
  const pkgPath = join(targetCwd, "package.json");
  if (!fsExists(pkgPath)) return { scripts: [], blocked: [], hasPackageJson: false };
  let scripts: Record<string, string> = {};
  try {
    scripts = (JSON.parse(fsRead(pkgPath, "utf8")).scripts ?? {}) as Record<string, string>;
  } catch {
    return { scripts: [], blocked: [], hasPackageJson: true };
  }
  const present = Object.keys(scripts);
  const blocked = allowE2e ? [] : present.filter((n) => BLOCKED_RE.test(n) || BLOCKED_RE.test(scripts[n] ?? ""));
  const selected = VERIFIABLE_SCRIPTS.filter(
    (n) => n in scripts && (allowE2e || !BLOCKED_RE.test(scripts[n] ?? "")),
  ) as unknown as string[];
  return { scripts: selected, blocked, hasPackageJson: true };
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = 300_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : (err as { code?: number }).code ?? 1) : 0;
      const out = `${stdout ?? ""}${stderr ?? ""}`;
      resolve({ code: typeof code === "number" ? code : 1, out: out.split("\n").slice(-40).join("\n") });
    });
  });
}

/**
 * Run relevant checks for the target project. Inspects package.json first;
 * records skipped/blocked honestly. Never runs Playwright/E2E unless allowE2e.
 */
export async function runVerification(targetCwd: string, opts: { allowE2e?: boolean } = {}): Promise<CheckResult[]> {
  const { scripts, blocked, hasPackageJson } = discoverChecks(targetCwd, opts.allowE2e);
  const results: CheckResult[] = [];
  for (const name of blocked) {
    results.push({ name, command: null, status: "skipped", detail: `Blocked by harness policy (E2E/Playwright not auto-run): ${name}` });
  }
  if (!hasPackageJson) {
    results.push({ name: "discover", command: null, status: "skipped", detail: "No package.json in target; no npm checks discovered. Run the project's own checks manually if applicable." });
    return results;
  }
  if (scripts.length === 0) {
    results.push({ name: "discover", command: null, status: "skipped", detail: "No whitelisted scripts (test/typecheck/lint/build/check) in package.json." });
    return results;
  }
  for (const name of scripts) {
    const { code, out } = await run("npm", ["run", name], targetCwd);
    results.push({
      name,
      command: `npm run ${name}`,
      status: code === 0 ? "passed" : "failed",
      exitCode: code,
      detail: out.trim() || `(exit ${code}, no output)`,
    });
  }
  return results;
}

export function hasFailures(checks: CheckResult[]): boolean {
  return checks.some((c) => c.status === "failed");
}
