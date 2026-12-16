import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserResult } from "./workflow-state.js";
import { PATHS } from "./paths.js";

const UI_FILE_RE = /\.(tsx|jsx|css|scss|html|vue|svelte)$/i;
const UI_PATH_RE = /(^|\/)(components|pages|app|views|ui|styles|public|src\/routes)(\/|$)/i;
const UI_TASK_RE = /\b(layout|navigation|nav bar|sidebar|form|button|modal|dialog|responsive|frontend|front-end|ui\b|ux\b|visual|render|page|screen)\b/i;

/** Conditional browser verification: only when UI/frontend behavior plausibly changed. */
export function browserWarranted(changedFiles: string[], task: string): boolean {
  const fileMatch = changedFiles.some((f) => UI_FILE_RE.test(f) || UI_PATH_RE.test(f));
  const taskMatch = UI_TASK_RE.test(task);
  return fileMatch || (taskMatch && changedFiles.length > 0);
}

/**
 * Resolve a bare command name ONCE via `which`, capturing the absolute path
 * so every later exec uses that exact binary (no per-call PATH re-resolution
 * TOCTOU where a swapped PATH entry could substitute a different program
 * between the check and `open`/`snapshot`/`screenshot`/`close`).
 * Synchronous spawn throws (e.g. ENOEXEC for a `which` binary without a
 * usable exec format) are converted to null instead of escaping.
 */
function which(cmd: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile("which", [cmd], (err, stdout) => {
        if (err) return resolve(null);
        const resolved = (stdout ?? "").trim().split("\n")[0]?.trim() ?? "";
        resolve(resolved && isAbsolute(resolved) ? resolved : null);
      });
    } catch {
      resolve(null);
    }
  });
}

function run(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.trim().split("\n").slice(-30).join("\n") }),
      );
    } catch (err) {
      // execFile can throw synchronously (ENOEXEC for a text file without a
      // shebang, EACCES races, …) instead of reporting via the callback.
      // Convert to a normal failure so callers return status:"failed"
      // rather than crashing out of verify().
      resolve({ ok: false, out: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * HAQI_BROWSER_CMD policy: reject values containing whitespace (or starting with "-").
 * A value containing "/" is treated as a path and must be ABSOLUTE (relative
 * paths like ./bin/x would resolve against the harness process cwd, not the
 * target — rejected), exist, be a file, and be executable. Any other (bare)
 * value must be found via `which`. This prevents a configured value such as
 * "agent-browser --evil" or an arbitrary shell fragment from being executed;
 * execFile never invokes a shell either way.
 */
async function resolveBrowserCmd(
  raw: string | undefined,
): Promise<{ cmd: string } | { error: string }> {
  const cmd = (raw ?? "").trim() || "agent-browser";
  if (/\s/.test(cmd) || cmd.includes("\0") || cmd.startsWith("-")) {
    return { error: `Invalid HAQI_BROWSER_CMD "${cmd}": must be a bare command name on PATH or an executable path, without whitespace.` };
  }
  if (cmd.includes("/")) {
    if (!isAbsolute(cmd)) {
      return { error: `Invalid HAQI_BROWSER_CMD "${cmd}": paths must be absolute (relative paths are rejected).` };
    }
    try {
      accessSync(cmd, constants.X_OK);
      if (!statSync(cmd).isFile()) throw new Error("not a file");
      return { cmd };
    } catch {
      return { error: `Invalid HAQI_BROWSER_CMD "${cmd}": path does not exist, is not a file, or is not executable.` };
    }
  }
  const resolved = await which(cmd);
  if (!resolved) {
    return { error: `No interactive browser tool found (${cmd} not on PATH). Install it or set HAQI_BROWSER_CMD; code-inspection alone is not claimed as browser verification.` };
  }
  try {
    accessSync(resolved, constants.X_OK);
    if (!statSync(resolved).isFile()) throw new Error("not a file");
  } catch {
    return { error: `No interactive browser tool found (${cmd} not on PATH). Install it or set HAQI_BROWSER_CMD; code-inspection alone is not claimed as browser verification.` };
  }
  // Exec the resolved absolute path for every subcommand (see which()).
  return { cmd: resolved };
}

/** Strip any userinfo so credentials never leak into persisted reasons/logs. */
function redactUserinfo(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = "";
      u.password = "";
      return u.href;
    }
    return raw;
  } catch {
    return raw.replace(/\/\/[^/@\s]*@/, "//***@");
  }
}

/**
 * Validate HAQI_BROWSER_URL, falling back to <cwd>/index.html as a file URL.
 * Only http/https/file URLs are allowed; values starting with "-" are rejected
 * so the URL can never be interpreted as a flag by the browser CLI. The
 * NORMALIZED `parsed.href` (percent-encoded, parser-canonical) is passed to
 * the CLI — never the raw input, whose embedded whitespace/control characters
 * the WHATWG parser would silently strip, creating a validator/downstream
 * parser differential. Embedded credentials and whitespace/control characters
 * are rejected outright; `file:` URLs must name an existing regular file
 * inside the target directory.
 */
function resolveBrowserUrl(
  raw: string | undefined,
  targetCwd: string,
): { url: string } | { error: string; invalid: boolean } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    const index = join(targetCwd, "index.html");
    if (existsSync(index)) return { url: pathToFileURL(index).href };
    return {
      error: "No URL to inspect: set HAQI_BROWSER_URL (dev server) — harness will not guess/start servers.",
      invalid: false,
    };
  }
  const shown = redactUserinfo(trimmed);
  if (trimmed.startsWith("-")) {
    return { error: `Invalid HAQI_BROWSER_URL "${shown}": URLs starting with "-" are rejected.`, invalid: true };
  }
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    return { error: `Invalid HAQI_BROWSER_URL "${shown}": URLs must not contain whitespace or control characters.`, invalid: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { error: `Invalid HAQI_BROWSER_URL "${shown}": not a valid URL.`, invalid: true };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") {
    return { error: `Invalid HAQI_BROWSER_URL "${shown}": only http, https, and file URLs are allowed.`, invalid: true };
  }
  if (parsed.username || parsed.password) {
    return { error: `Invalid HAQI_BROWSER_URL "${shown}": URLs with embedded credentials are not allowed.`, invalid: true };
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.hostname || !parsed.host) {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": http/https URLs must include a host.`, invalid: true };
    }
    // `http:///path` parses (host="path") only by collapsing the extra slash —
    // reject the triple-slash form in the raw input so the host is unambiguous.
    if (/^https?:\/\/\//i.test(trimmed)) {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": http/https URLs must include a host after "//".`, invalid: true };
    }
  }
  if (parsed.protocol === "file:") {
    if (!parsed.pathname || parsed.pathname === "/") {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": file URLs must name a file path.`, invalid: true };
    }
    let filePath: string;
    try {
      filePath = fileURLToPath(parsed);
    } catch {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": not a valid file path.`, invalid: true };
    }
    // Containment: the realpath (symlinks and `%2e%2e` dot-segments already
    // normalized by the URL parser) must be a regular file INSIDE the target
    // tree. Without this, `file:///etc/hosts` or a symlinked path inside the
    // target would let the browser snapshot arbitrary local files outside
    // the workspace being verified.
    let realFile: string;
    let realTarget: string;
    let isRegularFile: boolean;
    try {
      realFile = realpathSync(filePath);
      realTarget = realpathSync(targetCwd);
      isRegularFile = statSync(realFile).isFile();
    } catch {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": file does not exist.`, invalid: true };
    }
    if (!isRegularFile) {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": file URL must name a regular file.`, invalid: true };
    }
    const rel = relative(realTarget, realFile);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return { error: `Invalid HAQI_BROWSER_URL "${shown}": file URL must be inside the target directory.`, invalid: true };
    }
  }
  return { url: parsed.href };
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
  async verify(targetCwd, _changedFiles, _task) {
    const cmdRes = await resolveBrowserCmd(process.env.HAQI_BROWSER_CMD);
    if ("error" in cmdRes) return { status: "skipped", reason: cmdRes.error };
    const cmd = cmdRes.cmd;
    const urlRes = resolveBrowserUrl(process.env.HAQI_BROWSER_URL, targetCwd);
    if ("error" in urlRes) {
      return urlRes.invalid
        ? { status: "failed", reason: urlRes.error }
        : { status: "skipped", reason: urlRes.error };
    }
    const url = urlRes.url;
    const open = await run(cmd, ["open", url]);
    if (!open.ok) return { status: "failed", reason: `browser open failed: ${open.out}` };
    try {
      const snap = await run(cmd, ["snapshot"]);
      if (!snap.ok) return { status: "failed", reason: `snapshot failed: ${snap.out}` };
      // "performed" must mean evidence was actually captured: a blank/empty
      // snapshot (error page, SPA shell that never rendered, about:blank)
      // is a failure, not a successful verification.
      if (!snap.out.trim()) {
        return { status: "failed", reason: `blank snapshot: browser returned an empty snapshot for ${url}.` };
      }
      // A non-empty snapshot of a browser/dev-server error page is not
      // evidence the app rendered. Reject known browser-unreachable
      // signatures only — bare "404"/"not found" text is legitimate page
      // content (e.g. a post explaining HTTP 404) and must not fail.
      const ERROR_SNAPSHOT_RE =
        /(can(?:'|’)?t be reached|cannot be reached|ERR_CONNECTION|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED)/i;
      if (ERROR_SNAPSHOT_RE.test(snap.out)) {
        return { status: "failed", reason: `error-page snapshot: browser returned an error page for ${url}, not app content.` };
      }
      let shot: string;
      try {
        mkdirSync(PATHS.logsDir, { recursive: true });
        shot = join(PATHS.logsDir, `browser-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
        const screenshot = await run(cmd, ["screenshot", shot]);
        if (!screenshot.ok) {
          return { status: "failed", reason: `screenshot failed: ${screenshot.out || "unknown error"}` };
        }
        // Exit-ok is not evidence: the artifact must be a regular file
        // (lstat — a pre-planted/tool-created symlink to a large file must
        // not satisfy the size check), non-empty, with PNG or JPEG magic.
        let shotProblem: string | null = null;
        try {
          const st = lstatSync(shot);
          if (st.isSymbolicLink()) shotProblem = "is a symlink";
          else if (!st.isFile()) shotProblem = "is not a regular file";
          else if (st.size <= 0) shotProblem = "is empty";
          else {
            const fd = openSync(shot, "r");
            try {
              const head = Buffer.alloc(8);
              const n = readSync(fd, head, 0, 8, 0);
              const isPng =
                n >= 8 &&
                head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 &&
                head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
              const isJpeg = n >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
              if (!isPng && !isJpeg) shotProblem = "has no PNG/JPEG magic";
            } finally {
              closeSync(fd);
            }
          }
        } catch {
          shotProblem = "is missing";
        }
        if (shotProblem) {
          return { status: "failed", reason: `screenshot invalid (${shotProblem}): ${shot}` };
        }
      } catch (err) {
        return { status: "failed", reason: `screenshot failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      return {
        status: "performed",
        reason: `Opened ${url} and captured snapshot + screenshot ${shot}.`,
        observation: snap.out.slice(0, 2000),
      };
    } finally {
      // Best-effort: closing the browser must never change the verification result.
      await run(cmd, ["close"]).catch(() => undefined);
    }
  },
};

export const noBrowserVerifier: BrowserVerifier = {
  async verify() {
    return { status: "skipped", reason: "Browser verification disabled by configuration (--no-browser or config)." };
  },
};

/**
 * Changed files via `git status --porcelain -z`. On any error (git missing,
 * not a repo, timeout, …) returns [] — indistinguishable from a clean tree,
 * so callers must not treat [] as proof nothing changed (browserWarranted
 * may false-negative in that case; accepted, documented behavior).
 */
export function changedFilesFromGit(targetCwd: string): Promise<string[]> {
  return new Promise((resolve) => {
    try {
    execFile(
      "git",
      ["-C", targetCwd, "status", "--porcelain", "-z", "--untracked-files=all"],
      { timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve([]);
        const files: string[] = [];
        const fields = stdout.split("\0");
        for (let i = 0; i < fields.length; i++) {
          const entry = fields[i];
          if (!entry || entry.length < 4) continue;
          const status = entry.slice(0, 2);
          const path = entry.slice(3);
          if (!path) continue;
          // Rename/copy: in -z mode the entry carries the new ("to") path and the
          // next NUL field is the original path, which we consume and skip.
          if (status.includes("R") || status.includes("C")) i++;
          files.push(path);
        }
        resolve(files);
      },
    );
    } catch {
      resolve([]);
    }
  });
}
