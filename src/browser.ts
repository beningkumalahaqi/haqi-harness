import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BrowserResult } from "./workflow-state.js";
import { PATHS } from "./paths.js";

const UI_FILE_RE = /\.(tsx|jsx|css|scss|html|vue|svelte)$/i;
const UI_PATH_RE = /(^|\/)(components|pages|app|views|ui|styles|public|src\/routes)(\/|$)/i;
const UI_TASK_RE = /\b(layout|navigation|nav bar|sidebar|form|button|modal|dialog|responsive|frontend|front-end|ui\b|ux\b|visual|render|page|screen)\b/i;

/** Conditional browser verification: only when UI/frontend behavior plausibly changed. */
export function browserWarranted(changedFiles: string[], task: string): boolean {
  if (changedFiles.some((f) => UI_FILE_RE.test(f) || UI_PATH_RE.test(f))) return true;
  return UI_TASK_RE.test(task) && changedFiles.length > 0 ? true : UI_TASK_RE.test(task);
}

function which(cmd: string): Promise<boolean> {
  return new Promise((resolve) => execFile("which", [cmd], (err) => resolve(!err)));
}

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.trim().split("\n").slice(-30).join("\n") }),
    );
  });
}

export interface BrowserVerifier {
  verify(targetCwd: string, changedFiles: string[], task: string): Promise<BrowserResult>;
}

/**
 * Lightweight interactive browser check via the `agent-browser` CLI when available.
 * Never runs Playwright E2E suites. If no browser tool is installed, reports skipped honestly.
 * Set HAQI_BROWSER_URL to the running dev-server URL; otherwise tries <cwd>/index.html.
 */
export const agentBrowserVerifier: BrowserVerifier = {
  async verify(targetCwd, changedFiles, task) {
    if (!(await which(process.env.HAQI_BROWSER_CMD || "agent-browser"))) {
      return { status: "skipped", reason: "No interactive browser tool found (agent-browser not on PATH). Install it or set HAQI_BROWSER_CMD; code-inspection alone is not claimed as browser verification." };
    }
    const cmd = process.env.HAQI_BROWSER_CMD || "agent-browser";
    const url = process.env.HAQI_BROWSER_URL || (existsSync(join(targetCwd, "index.html")) ? `file://${join(targetCwd, "index.html")}` : "");
    if (!url) {
      return { status: "skipped", reason: "No URL to inspect: set HAQI_BROWSER_URL (dev server) — harness will not guess/start servers." };
    }
    const open = await run(cmd, ["open", url]);
    if (!open.ok) return { status: "failed", reason: `browser open failed: ${open.out}` };
    const snap = await run(cmd, ["snapshot"]);
    const shot = join(PATHS.logsDir, `browser-${Date.now()}.png`);
    const screenshot = await run(cmd, ["screenshot", shot]);
    return {
      status: snap.ok ? "performed" : "failed",
      reason: snap.ok ? `Opened ${url} and captured snapshot${screenshot.ok ? ` + screenshot ${shot}` : ""}.` : `snapshot failed: ${snap.out}`,
      observation: snap.ok ? snap.out.slice(0, 2000) : undefined,
    };
  },
};

export const noBrowserVerifier: BrowserVerifier = {
  async verify() {
    return { status: "skipped", reason: "Browser verification disabled by configuration (--no-browser or config)." };
  },
};

export function changedFilesFromGit(targetCwd: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile("git", ["-C", targetCwd, "status", "--porcelain"], { timeout: 30_000 }, (err, stdout) => {
      if (err) return resolve([]);
      const files = stdout
        .split("\n")
        .map((l) => l.slice(3).trim())
        .filter(Boolean)
        .map((f) => f.replace(/^"|"$/g, ""));
      resolve(files);
    });
  });
}
