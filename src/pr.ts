import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { browserWarranted } from "./browser.js";
import { PATHS } from "./paths.js";
import type { WorkflowRecord } from "./workflow-state.js";

function gitRaw(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; errOut: string }> {
  return new Promise((resolve) =>
    // 64MB ceiling: `ls-files -z` on large repos legitimately exceeds 1MB, and
    // an overflow there would corrupt treeSignature's enumeration (null).
    execFile("git", ["-C", cwd, ...args], { timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: stdout ?? "", errOut: stderr ?? "" }),
    ),
  );
}

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return gitRaw(cwd, args).then(({ ok, out, errOut }) => ({ ok, out: `${out}${errOut}`.trim() }));
}

/**
 * Stream `git diff HEAD --binary` stdout into `hash` incrementally — the diff
 * can be arbitrarily large (big binaries) and must never be buffered whole in
 * memory (the previous buffered capture failed closed past a 32MB maxBuffer,
 * false-blocking legitimate large diffs). Resolves false on spawn error,
 * timeout, or nonzero exit; partial bytes already hashed are then discarded
 * by the caller (null signature). Resolves `{ ok, bytes }` (bytes hashed).
 */
function hashGitDiffHead(
  hash: ReturnType<typeof createHash>,
  cwd: string,
): Promise<{ ok: boolean; bytes: number }> {
  return new Promise((resolve) => {
    let bytes = 0;
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, bytes });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn("git", ["-C", cwd, "diff", "HEAD", "--binary"], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return resolve({ ok: false, bytes });
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      done(false);
    }, 60_000);
    child.stderr?.on("data", () => undefined); // drain so git cannot block on a full pipe
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    child.on("error", () => done(false));
    child.on("close", (code) => done(code === 0));
  });
}

/**
 * Strip URL userinfo (`user` or `user:password`) from free text before it is
 * published in the PR title/body. Task text, reports, check details, and
 * browser reasons are operator/agent-controlled prose that may incidentally
 * contain credentialed URLs; GitHub PRs are widely visible, so redact here
 * at composition time (the browser module's own redactor only covers its
 * incoming URL env var, not these fields).
 */
function redactUserinfoText(text: string): string {
  return text.replace(/(https?:\/\/)(?:[^/\s:@]+(?::[^/\s@]*)?@)/g, "$1");
}

/**
 * `git ls-remote origin <refs...>` → ref → SHA map.
 * Throws on git failure (network/auth/…) so callers can distinguish
 * "ls-remote failed" from an empty result ("remote branch missing").
 */
async function lsRemoteRefs(cwd: string, refs: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const res = await gitRaw(cwd, ["ls-remote", "origin", ...refs]);
  if (!res.ok) {
    const firstLine = redactUserinfoText((res.errOut.trim().split("\n")[0] ?? "").trim());
    throw new Error(firstLine ? `ls-remote failed: ${firstLine}` : "ls-remote failed");
  }
  for (const line of res.out.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) map.set(parts[1], parts[0]);
  }
  return map;
}

const PR_LOCK_TIMEOUT_MS = 5_000;
const PR_LOCK_STALE_MS = 120_000;

function prLockPaths(branch: string): { lockPath: string; donePath: string } {
  // Injective keying: sanitized names alone collide (`feature/x` vs
  // `feature_x`); prefix a branch hash so distinct branches never share a
  // lock/marker while filenames stay readable and filesystem-safe.
  const digest = createHash("sha256").update(branch).digest("hex").slice(0, 16);
  const safeBranch = branch.replace(/[^A-Za-z0-9._-]/g, "_");
  const key = `${digest}-${safeBranch}`;
  return {
    lockPath: join(PATHS.logsDir, `pr-${key}.lock`),
    donePath: join(PATHS.logsDir, `pr-${key}.done`),
  };
}

interface PrLock {
  fd: number;
  lockPath: string;
  token: string;
  heartbeat: ReturnType<typeof setInterval>;
}

const PR_LOCK_HEARTBEAT_MS = 10_000;

/** ESRCH = dead; EPERM = alive but not ours; anything else: assume alive. */
function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Stale check for a contended PR lock. True → break it: holder pid dead
 * (ESRCH), or content timestamp (line 3, refreshed by heartbeat) older than
 * PR_LOCK_STALE_MS. Legacy single-line `pid:token` locks parse pid from
 * line 1 and fall back to mtime for age. Null → lock vanished (retry now).
 */
function prLockIsStale(lockPath: string): boolean | null {
  let content: string;
  let mtimeMs: number;
  try {
    content = readFileSync(lockPath, "utf8");
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return null;
  }
  const lines = content.split("\n");
  const pid = Number.parseInt((lines[0] ?? "").split(":")[0] ?? "", 10);
  if (Number.isFinite(pid) && pid > 0 && !pidIsAlive(pid)) return true;
  const tsMs = lines[2] ? Date.parse(lines[2].trim()) : NaN;
  const ageBase = Number.isFinite(tsMs) ? tsMs : mtimeMs;
  return Date.now() - ageBase > PR_LOCK_STALE_MS;
}

/**
 * Cross-process claim for push+gh, keyed by branch. The in-memory
 * `prAuthorized` consume in createPr only serializes callers sharing one
 * record object; separate `haqi pr --yes` processes each load their own
 * copy and both set it true locally. This exclusive `wx` lockfile (5s
 * acquire timeout; stale-broken when the holder pid is dead or its
 * heartbeat timestamp is >120s old) serializes them so only one reaches
 * `gh`. Lock content is pid/token/heartbeat-ts lines (as the workflow run
 * lock); the holder rewrites the timestamp in place every 10s so a live
 * holder is never stale-broken. A post-success done-marker (pin SHA +
 * timestamp) additionally stops a second process that acquires the lock
 * right after the winner releases it from issuing a duplicate
 * `gh pr create` for the same pin.
 */
const DONE_MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Delete `.done` markers older than 7 days (mtime) so logs/ does not grow per-branch forever. Best-effort, bounded. */
function sweepExpiredDoneMarkers(): void {
  try {
    const cutoff = Date.now() - DONE_MARKER_MAX_AGE_MS;
    for (const name of readdirSync(PATHS.logsDir)) {
      if (!name.endsWith(".done")) continue;
      try {
        const p = join(PATHS.logsDir, name);
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
      } catch {
        /* ignore per-file errors */
      }
    }
  } catch {
    /* logs dir unreadable/absent: nothing to sweep */
  }
}

async function acquirePrLock(branch: string): Promise<PrLock> {
  mkdirSync(PATHS.logsDir, { recursive: true });
  sweepExpiredDoneMarkers();
  const { lockPath } = prLockPaths(branch);
  const token = randomUUID();
  const content = `${process.pid}\n${token}\n${new Date().toISOString()}\n`;
  const tsOffset = content.indexOf("\n", content.indexOf("\n") + 1) + 1;
  const deadline = Date.now() + PR_LOCK_TIMEOUT_MS;
  for (;;) {
    let fd: number | undefined;
    try {
      fd = openSync(lockPath, "wx");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (fd !== undefined) {
      try {
        writeFileSync(fd, content);
      } catch (err) {
        // We created this lockfile (wx succeeded): close + unlink so a
        // failed write cannot leak the fd or orphan the lock for 120s.
        try {
          closeSync(fd);
        } catch {
          /* already closed */
        }
        try {
          rmSync(lockPath, { force: true });
        } catch {
          /* best-effort cleanup; rethrowing the write error below */
        }
        throw err;
      }
      const heartbeat = setInterval(() => {
        try {
          const lines = readFileSync(lockPath, "utf8").split("\n");
          if (lines[1] === token) writeSync(fd, new Date().toISOString(), tsOffset, "ascii");
        } catch {
          /* best-effort; a missed beat only delays freshness */
        }
      }, PR_LOCK_HEARTBEAT_MS);
      return { fd, lockPath, token, heartbeat };
    }
    const stale = prLockIsStale(lockPath);
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${PR_LOCK_TIMEOUT_MS}ms acquiring PR lock for branch "${branch}"; another PR creation for this branch may be in progress.`,
      );
    }
    if (stale === null) continue; // lock vanished between open and read: retry immediately
    if (stale) {
      rmSync(lockPath, { force: true }); // stale lock from a dead/expired creator: break it
      continue;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

function releasePrLock(lock: PrLock): void {
  clearInterval(lock.heartbeat);
  try {
    closeSync(lock.fd);
  } catch {
    /* already closed */
  }
  try {
    // Only remove our own lock (a stale-break may have replaced it):
    // unlink iff line 2 still carries our token.
    const lines = readFileSync(lock.lockPath, "utf8").split("\n");
    if (lines[1] === lock.token) rmSync(lock.lockPath, { force: true });
  } catch {
    /* lock already gone */
  }
}

/** Refuse a duplicate `gh pr create` for a pin a recent createPr already pushed+created. */
function assertPrNotAlreadyCreated(branch: string, pin: string): void {
  const { donePath } = prLockPaths(branch);
  let content: string;
  try {
    content = readFileSync(donePath, "utf8");
  } catch {
    return;
  }
  const [doneSha, doneTs] = content.trim().split(/\s+/);
  if (doneSha === pin && Number(doneTs) && Date.now() - Number(doneTs) < PR_LOCK_STALE_MS) {
    throw new Error(
      `PR already created for branch "${branch}" at ${pin} by another process; refusing duplicate gh pr create.`,
    );
  }
}

function markPrCreated(branch: string, pin: string): void {
  try {
    mkdirSync(PATHS.logsDir, { recursive: true });
    writeFileSync(prLockPaths(branch).donePath, `${pin} ${Date.now()}\n`);
  } catch {
    /* marker is best-effort duplicate protection, never block the result */
  }
}

/**
 * Post-create verification data: `gh pr view --json headRefOid,baseRefOid`.
 * `parsed` distinguishes a JSON view with null/missing fields (fail-closed
 * per caller) from an unavailable/unparseable view (gh error, no JSON —
 * legacy best-effort path, e.g. a gh too old for these fields).
 */
async function ghPrView(
  cwd: string,
  url: string,
): Promise<{ headRefOid: string | null; baseRefOid: string | null; parsed: boolean }> {
  const fallback = { headRefOid: null, baseRefOid: null, parsed: false };
  const out = await new Promise<string | null>((resolve) => {
    try {
      execFile("gh", ["pr", "view", url, "--json", "headRefOid,baseRefOid"], { cwd, timeout: 30_000 }, (err, stdout) =>
        resolve(err ? null : (stdout ?? "")),
      );
    } catch {
      resolve(null);
    }
  });
  if (!out) return fallback;
  try {
    const parsed = JSON.parse(out) as { headRefOid?: unknown; baseRefOid?: unknown };
    return {
      headRefOid: typeof parsed.headRefOid === "string" && parsed.headRefOid ? parsed.headRefOid : null,
      baseRefOid: typeof parsed.baseRefOid === "string" && parsed.baseRefOid ? parsed.baseRefOid : null,
      parsed: true,
    };
  } catch {
    return fallback;
  }
}

/** Parse `git status --porcelain -z` output (NUL-terminated fields, unquoted paths). */
function parsePorcelainZ(out: string): string[] {
  const files: string[] = [];
  const fields = out.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    // Rename/copy: the entry carries the new ("to") path; the next NUL field is
    // the original path and is consumed/skipped.
    if (status.includes("R") || status.includes("C")) i++;
    files.push(path);
  }
  return files;
}

/** Sanity ceiling on total untracked bytes content-hashed per signature. */
const TREE_HASH_BUDGET_BYTES = 512 * 1024 * 1024;

/**
 * Stream a file's contents into `hash` via an already-open fd (memory bounded
 * by chunk size); returns bytes hashed. Caller opened with O_NONBLOCK and
 * fstat-verified a regular file, so FIFOs/devices can never block here, and
 * the in-loop cap stops reading once `cap` bytes were hashed even if the
 * file grows after the stat (TOCTOU-safe budget).
 */
function hashFileFdSync(hash: ReturnType<typeof createHash>, fd: number, cap: number): number {
  const buf = Buffer.alloc(64 * 1024);
  let hashed = 0;
  while (hashed < cap) {
    const n = readSync(fd, buf, 0, Math.min(buf.length, cap - hashed), null);
    if (n <= 0) break;
    hash.update(buf.subarray(0, n));
    hashed += n;
  }
  return hashed;
}

/**
 * Content-aware working-tree signature (the verification binding):
 * sha256 over `git diff HEAD --binary` (tracked staged+unstaged content,
 * streamed into the hash — never buffered whole; staging-invariant, unlike
 * porcelain XY codes) plus, for each untracked file (`git ls-files --others
 * --exclude-standard -z`, sorted), its path and full streamed content hash.
 * Sanity ceiling: once 512MB of untracked content has been hashed, files
 * beyond the budget contribute path+size+mtime instead of content.
 * A clean tree hashes to sha256("").
 * Returns null when the tree cannot be enumerated (not a repo, diff failure
 * with a resolvable HEAD, ls-files failure) — callers treat null as mismatch.
 *
 * NOTE: skip-worktree/assume-unchanged entries are invisible to both diff
 * and ls-files; previewPr blocks separately when any exist.
 */
export async function treeSignature(cwd: string): Promise<string | null> {
  const hash = createHash("sha256");
  const headRes = await gitRaw(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const headOk = headRes.ok && headRes.out.trim().length > 0;
  if (headOk) {
    const diff = await hashGitDiffHead(hash, cwd);
    if (!diff.ok) return null;
    if (diff.bytes > 0) hash.update("\0");
  }
  const untrackedRes = await gitRaw(cwd, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name"]);
  if (!untrackedRes.ok) return null;
  const untracked = untrackedRes.out.split("\0").filter(Boolean).sort();
  if (untracked.length === 0) return hash.digest("hex");
  // Resolve repo-root-relative paths (`--full-name`) against the toplevel.
  const topRes = await gitRaw(cwd, ["rev-parse", "--show-toplevel"]);
  const root = topRes.ok && topRes.out.trim() ? topRes.out.trim() : cwd;
  let budget = TREE_HASH_BUDGET_BYTES;
  for (const relPath of untracked) {
    hash.update(relPath);
    hash.update("\0");
    const absPath = join(root, relPath);
    let size = -1;
    let mtimeMs = -1;
    try {
      const st = statSync(absPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      size = -1;
    }
    if (size < 0) {
      hash.update("unreadable\0");
      continue;
    }
    if (budget <= 0 || size > budget) {
      hash.update(`size:${size}:mtime:${mtimeMs}\0`);
      continue;
    }
    // Open by handle (O_NONBLOCK so a FIFO/device can never block the open),
    // fstat-verify a regular file, then stream from the fd with an in-loop
    // byte cap — a path-based createReadStream would hang forever on an
    // untracked symlink-to-FIFO and could overrun the budget on growth.
    let fd: number | undefined;
    try {
      fd = openSync(absPath, constants.O_RDONLY | constants.O_NONBLOCK);
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        hash.update(`nonregular:${fst.size}:${fst.mtimeMs}\0`);
        continue;
      }
      const hashed = hashFileFdSync(hash, fd, budget);
      budget -= hashed;
      hash.update(hashed < fst.size ? `\0truncated:${fst.size}:${fst.mtimeMs}\0` : "\0");
    } catch {
      hash.update(`unreadable:size:${size}:mtime:${mtimeMs}\0`);
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* best effort */
        }
      }
    }
  }
  return hash.digest("hex");
}

export interface PrPreview {
  branch: string;
  targetBranch: string;
  changedFiles: string[];
  diffstat: string;
  title: string;
  body: string;
  ready: boolean;
  blockers: string[];
  /** HEAD commit the diff/status above were computed against ("" if unresolvable). */
  headSha: string;
  /** Resolved base commit (`origin/<targetBranch>` after fetch, else local), "" if unresolved. */
  baseSha: string;
}

export async function previewPr(record: WorkflowRecord): Promise<PrPreview> {
  const cwd = record.targetCwd;
  const blockers: string[] = [];

  // Pin the commit being previewed: captured at start and re-checked at end
  // (below). A HEAD move mid-preview mixes branch/status/diff from different
  // commits, so any change makes the preview not-ready (createPr pushes THIS
  // sha, never a re-resolved symbolic HEAD).
  const headStartRes = await git(cwd, ["rev-parse", "HEAD"]);
  const headShaStart = headStartRes.ok ? headStartRes.out : "";

  const isRepo = (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).ok;
  if (!isRepo) blockers.push("target is not a git repository");
  const originOk = (await git(cwd, ["remote", "get-url", "origin"])).ok;
  if (!originOk) blockers.push("no git remote 'origin'");

  const branchRes = await gitRaw(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.ok && branchRes.out.trim() ? branchRes.out.trim() : "(unknown)";
  if (branchRes.ok && branch === "HEAD") blockers.push("detached HEAD (no branch checked out)");
  if (isRepo && !branchRes.ok) blockers.push("no commits on HEAD (could not resolve current branch)");

  const targetBranch = process.env.HAQI_PR_BASE?.trim() || "main";
  const baseBadChars = /[*?:[~^\\]/.test(targetBranch) || targetBranch.includes("..");
  let baseInvalid = targetBranch.startsWith("-") || baseBadChars;
  if (targetBranch.startsWith("-")) {
    blockers.push(`invalid base branch "${targetBranch}": must not start with "-"`);
  } else if (baseBadChars) {
    blockers.push(
      `invalid base branch "${targetBranch}": must not contain *, ?, :, [, ~, ^, \\ or ".."`,
    );
  }
  if (!baseInvalid && isRepo) {
    const fmt = await git(cwd, ["check-ref-format", `refs/heads/${targetBranch}`]);
    if (!fmt.ok) {
      baseInvalid = true;
      blockers.push(`invalid base branch "${targetBranch}": failed git check-ref-format`);
    }
  }
  if (targetBranch === branch) blockers.push(`base branch "${targetBranch}" must differ from head branch "${branch}"`);

  // Fresh working-tree state (never trust record.changedFiles for the preview).
  const statusRes = await gitRaw(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const statusFiles = statusRes.ok ? parsePorcelainZ(statusRes.out) : [];
  const dirty = statusRes.ok && statusFiles.length > 0;
  if (dirty) blockers.push("uncommitted changes present (dirty working tree)");

  // skip-worktree / assume-unchanged entries: `git ls-files -v` empirically
  // tags assume-unchanged `h` (including skip-worktree+assume-unchanged
  // combined, git 2.44) and pure skip-worktree uppercase `S`; the [a-zS]
  // regex below catches every lowercase variant plus `S`. Their content
  // changes are invisible to diff/status — neither the preview diff nor
  // treeSignature() can cover them, so fail outright rather than attest.
  // (Intent-to-add files tag `H` here but are covered: `git diff HEAD`
  // emits their full content.)
  if (isRepo) {
    const lvRes = await gitRaw(cwd, ["ls-files", "-v", "-z"]);
    if (lvRes.ok) {
      const flagged = lvRes.out
        .split("\0")
        .filter((line) => /^[a-zS] /.test(line))
        .map((line) => line.slice(2))
        .filter((name) => name.length > 0);
      if (flagged.length > 0) {
        blockers.push(
          `skip-worktree/assume-unchanged files present (${flagged.slice(0, 5).join(", ")}); verification binding cannot cover them`,
        );
      }
    }
  }

  // Refresh the base from origin before resolving it: a stale
  // remote-tracking ref (or stale local branch) diffs against the wrong
  // fork point — most visibly after the base was force-pushed/rewritten.
  // Fetching in preview is a deliberate side effect; failure is a blocker
  // (we then still fall back to local refs for the diff, but not-ready).
  // Resolve baseSha from origin/<base> after fetch, falling back to local.
  let resolvedBase: string | null = null;
  let baseSha = "";
  if (!baseInvalid && isRepo) {
    if (originOk) {
      const fetched = await gitRaw(cwd, [
        "fetch",
        "--quiet",
        "origin",
        `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`,
      ]);
      if (!fetched.ok) {
        const firstLine = redactUserinfoText((fetched.errOut.trim().split("\n")[0] ?? "").trim()).slice(0, 200);
        blockers.push(firstLine ? `could not fetch origin ${targetBranch}: ${firstLine}` : `could not fetch origin ${targetBranch}`);
      }
    }
    if ((await git(cwd, ["rev-parse", "--verify", "--quiet", `origin/${targetBranch}^{commit}`])).ok) {
      resolvedBase = `origin/${targetBranch}`;
    } else if ((await git(cwd, ["rev-parse", "--verify", "--quiet", `${targetBranch}^{commit}`])).ok) {
      resolvedBase = targetBranch;
    } else {
      blockers.push(`base branch "${targetBranch}" not found locally or on origin`);
    }
    if (resolvedBase) {
      const baseRes = await git(cwd, ["rev-parse", "--verify", "--quiet", `${resolvedBase}^{commit}`]);
      baseSha = baseRes.ok ? baseRes.out : "";
    }
  }

  // Diff vs base: `<resolvedBase>...HEAD`, falling back to its merge-base with HEAD.
  // Raw stdout is returned (no stderr merge / trim) so `--name-only -z` output
  // can be split on NUL with filenames preserved exactly (spaces, newlines,
  // unicode, leading/trailing spaces are all raw in -z mode).
  async function diffAgainstBase(args: string[]): Promise<{ ok: boolean; out: string }> {
    if (!resolvedBase) return { ok: false, out: "" };
    const first = await gitRaw(cwd, ["diff", ...args, `${resolvedBase}...HEAD`]);
    if (first.ok) return first;
    const mergeBase = await git(cwd, ["merge-base", resolvedBase, "HEAD"]);
    if (!mergeBase.ok || !mergeBase.out) return { ok: false, out: "" };
    return gitRaw(cwd, ["diff", ...args, `${mergeBase.out}...HEAD`]);
  }
  let diffstat = "";
  let diffFiles: string[] = [];
  let diffOk = false;
  if (resolvedBase) {
    const statRes = await diffAgainstBase(["--stat"]);
    diffOk = statRes.ok;
    diffstat = statRes.ok ? statRes.out.trim() : "";
    const nameRes = await diffAgainstBase(["--name-only", "-z"]);
    diffOk = diffOk && nameRes.ok;
    diffFiles = nameRes.ok ? nameRes.out.split("\0").filter(Boolean) : [];
  }
  if (isRepo && !baseInvalid && resolvedBase && !diffOk) {
    blockers.push(`could not diff against base "${targetBranch}" (base ref may not exist)`);
  }

  const changedFiles = dirty ? statusFiles : diffFiles;
  if (changedFiles.length === 0) {
    blockers.push(`empty diff: zero changed files vs base "${targetBranch}"`);
  }

  const mode = record.config?.mode;
  if (mode === "plan") blockers.push("plan mode: PR creation is not available for plan-only workflows");
  if (mode === "implement") {
    if (!record.plan) blockers.push("no plan recorded for this workflow");
    if (!record.report?.trim()) blockers.push("no report recorded for this workflow (implement mode)");
  }

  const checks = record.checks ?? [];
  if (checks.some((c) => c.status === "failed")) blockers.push("verification checks failed — resolve before PR");
  if (!checks.some((c) => c.status === "passed")) {
    blockers.push("no passed verification checks (all skipped or none recorded) — resolve before PR");
  }

  // Verification binding: the recorded checks only attest to the exact HEAD/working
  // tree verified. Fields are added by the workflow layer (cast until they land in
  // the WorkflowRecord type); legacy records with checks but no binding must
  // re-verify once to record them. Tree hash is content-aware (treeSignature);
  // pre-migration porcelain-only hashes simply mismatch and force a reverify.
  const binding = record as WorkflowRecord & { verifiedHeadSha?: string; verifiedTreeHash?: string; verifiedAt?: string };
  const verifiedHeadSha = binding.verifiedHeadSha;
  const verifiedTreeHash = binding.verifiedTreeHash;
  if (checks.length > 0 && !verifiedHeadSha && !verifiedTreeHash) {
    blockers.push("no verification binding recorded; run haqi resume --reverify");
  } else {
    if (verifiedHeadSha) {
      const headRes = await git(cwd, ["rev-parse", "HEAD"]);
      if (!headRes.ok || headRes.out !== verifiedHeadSha) {
        blockers.push(`HEAD changed since verification (was ${verifiedHeadSha.slice(0, 7)}); run haqi resume --reverify`);
      }
    }
    if (verifiedTreeHash) {
      const signature = await treeSignature(cwd);
      if (signature !== verifiedTreeHash) {
        blockers.push("working tree changed since verification; run haqi resume --reverify");
      }
    }
  }

  const browserWarrantedNow =
    Boolean(record.config?.browserVerificationWarranted) || browserWarranted(changedFiles, record.task ?? "");
  if (browserWarrantedNow) {
    const browserResult = record.browser;
    if (browserResult?.status === "failed") {
      blockers.push(`browser verification failed when warranted: ${browserResult.reason}`);
    } else if (browserResult?.status !== "performed") {
      blockers.push(
        browserResult?.status === "skipped"
          ? `browser verification was skipped when warranted: ${browserResult.reason}`
          : "browser verification not performed when warranted — resolve before PR",
      );
    }
  }

  // Re-check HEAD at end of preview: if it moved since capture, the
  // branch/status/diff above may describe different commits — not ready.
  const headEndRes = await git(cwd, ["rev-parse", "HEAD"]);
  const headShaEnd = headEndRes.ok ? headEndRes.out : "";
  if (headShaStart && headShaEnd && headShaEnd !== headShaStart) {
    blockers.push("HEAD moved during preview");
  }
  const headSha = headShaEnd || headShaStart;

  // Redact URL userinfo from every field that will be published to GitHub.
  const title = redactUserinfoText((record.task ?? "").slice(0, 80));
  const body = redactUserinfoText(
    [
      `## Summary`, record.report ?? record.task, ``, `## Verification`, ...checks.map((c) => `- ${c.name}: ${c.status} — ${(c.detail ?? "").split("\n")[0]}`),
      record.browser ? `- browser: ${record.browser.status} — ${record.browser.reason}` : `- browser: not warranted`,
      ``, `Harness workflow: ${record.id} (agent: ${record.agent}).`,
    ].join("\n"),
  );

  return {
    branch,
    targetBranch,
    changedFiles,
    diffstat,
    title,
    body,
    ready: blockers.length === 0,
    blockers,
    headSha,
    baseSha,
  };
}

/**
 * Create a PR. Requires explicit authorization: record.config.prAuthorized must be true
 * (set only by `haqi pr --yes` or interactive confirmation). Throws otherwise.
 * Authorization is CONSUMED synchronously at entry (set false before any await),
 * so concurrent or repeat calls with the same record object fail. The caller (cli)
 * still clears it in `finally` when persisting state — that is now a no-op.
 *
 * Cross-process safety: separate processes each hold their own record copy
 * with prAuthorized=true in memory only, so the sync consume cannot stop
 * them. createPr therefore claims an exclusive per-branch lockfile (see
 * acquirePrLock) around push+gh and re-checks the captured authorization
 * plus a post-success done-marker after acquiring it, so only one process
 * issues `gh pr create` for a given branch+pin.
 *
 * Commit pinning: the pushed SHA is `preview.headSha` from createPr's own
 * re-preview (previewPr itself re-checks HEAD start/end), never a fresh
 * symbolic-HEAD resolution — a HEAD move between the internal preview and
 * the pin therefore aborts instead of silently including un-previewed
 * commits. `expectedPreviewSha`, when supplied by the caller (e.g. cli's
 * displayed preview), must also match; standalone callers may omit it.
 * After pushing, remote head/base SHAs are re-checked via ls-remote before
 * `gh`, and the created PR's head/base OIDs are verified afterwards
 * fail-closed (detection: `gh` resolves branch names server-side, so a race
 * there can only be detected and reported, not fully prevented). The
 * done-marker is written only after that verification passes.
 */
export async function createPr(
  record: WorkflowRecord,
  expectedPreviewSha?: string,
): Promise<{ url: string; preview: PrPreview }> {
  if (!record.config?.prAuthorized) {
    throw new Error("PR creation is not authorized for this workflow. Run `haqi pr` to preview, then `haqi pr --yes` to authorize.");
  }
  const authorizedAtEntry = true;
  record.config.prAuthorized = false;
  // Re-verify immediately before pushing: the tree/branch may have changed since preview.
  const preview = await previewPr(record);
  if (!preview.ready) throw new Error(`Not ready to create PR: ${preview.blockers.join("; ")}`);
  if (expectedPreviewSha !== undefined && preview.headSha !== expectedPreviewSha) {
    throw new Error(
      `HEAD moved since preview (expected ${expectedPreviewSha || "(unresolved)"}, got ${preview.headSha || "(unresolved)"}); re-run preview`,
    );
  }
  const cwd = record.targetCwd;
  const pin = preview.headSha;
  if (!pin) throw new Error("could not resolve HEAD during PR creation; re-run preview");

  const lock = await acquirePrLock(preview.branch);
  try {
    // Re-check authorization after acquiring the cross-process claim: this
    // call captured it synchronously at entry (and consumed the flag, so
    // same-object repeats already failed); the lock serializes distinct
    // processes/record copies, and the done-marker stops a second process
    // from duplicating gh for the same pin after the winner releases.
    if (!authorizedAtEntry) {
      throw new Error("PR creation is not authorized for this workflow. Run `haqi pr` to preview, then `haqi pr --yes` to authorize.");
    }
    assertPrNotAlreadyCreated(preview.branch, pin);

    // Verify HEAD still equals the previewed pin before pushing by SHA.
    const headRes = await git(cwd, ["rev-parse", "HEAD"]);
    if (!headRes.ok || headRes.out !== pin) throw new Error("HEAD moved during PR creation; re-run preview");
    const push = await git(cwd, ["push", "-u", "origin", `${pin}:refs/heads/${preview.branch}`]);
    if (!push.ok) throw new Error(`git push failed: ${push.out}`);
    const headAfterPush = await git(cwd, ["rev-parse", "HEAD"]);
    if (!headAfterPush.ok || headAfterPush.out !== pin) throw new Error("HEAD moved during PR creation; re-run preview");

    // Pre-gh remote check: the pushed branch on origin must be exactly the
    // pin, and the base branch must not have drifted from preview.baseSha.
    // (`gh pr create --base` takes a branch NAME resolved server-side, so
    // this ls-remote pin check is what ties gh to the previewed base.)
    const headRef = `refs/heads/${preview.branch}`;
    const baseRef = `refs/heads/${preview.targetBranch}`;
    const remoteRefs = await lsRemoteRefs(cwd, [headRef, baseRef]); // throws "ls-remote failed: …" on git failure
    if (!remoteRefs.has(headRef)) {
      throw new Error(`remote branch "${preview.branch}" missing on origin after push (expected ${pin}); re-run preview`);
    }
    if (remoteRefs.get(headRef) !== pin) {
      throw new Error(
        `remote branch "${preview.branch}" moved after push (expected ${pin}, got ${remoteRefs.get(headRef)}); re-run preview`,
      );
    }
    if (!preview.baseSha) throw new Error("could not resolve base SHA during PR creation; re-run preview");
    if (!remoteRefs.has(baseRef)) {
      throw new Error(`base branch "${preview.targetBranch}" missing on origin (expected ${preview.baseSha}); re-run preview`);
    }
    if (remoteRefs.get(baseRef) !== preview.baseSha) {
      throw new Error(
        `base branch "${preview.targetBranch}" moved after preview (expected ${preview.baseSha}, got ${remoteRefs.get(baseRef)}); re-run preview`,
      );
    }

    mkdirSync(PATHS.logsDir, { recursive: true });
    const safeId = record.id.replace(/[^A-Za-z0-9_-]/g, "_");
    const bodyFile = join(PATHS.logsDir, `${safeId}-pr-body.md`);
    writeFileSync(bodyFile, preview.body);
    const created = await new Promise<{ ok: boolean; out: string }>((resolve) =>
      execFile("gh", ["pr", "create", "--title", preview.title, "--body-file", bodyFile, "--base", preview.targetBranch], { cwd, timeout: 120_000 }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.trim() }),
      ),
    );
    if (!created.ok) throw new Error(`gh pr create failed: ${created.out}`);
    const url = created.out.split(/\s+/).find((t) => t.startsWith("http")) ?? created.out;

    // Post-create verification (fail-closed on a parsed view): a null/missing
    // head OID in the JSON view is retried once after 1s (eventual
    // consistency), then throws — the PR may exist but is unverified. A
    // concrete head/base mismatch means the branch moved between push and
    // creation. An unparseable/unavailable view retains the legacy
    // best-effort path. The done-marker is written ONLY after verification
    // passes, so a mismatch does not block a corrective retry for the pin.
    let view = await ghPrView(cwd, url);
    if (view.parsed && !view.headRefOid) {
      await new Promise((r) => setTimeout(r, 1000));
      view = await ghPrView(cwd, url);
    }
    if (view.parsed && !view.headRefOid) {
      throw new Error(`could not verify PR head; check manually (${url})`);
    }
    if (view.parsed && view.headRefOid !== pin) {
      throw new Error(`PR head moved after creation; close and re-check (expected ${pin}, got ${view.headRefOid})`);
    }
    if (view.parsed && view.baseRefOid && preview.baseSha && view.baseRefOid !== preview.baseSha) {
      throw new Error(
        `PR base moved after creation; close and re-check (expected ${preview.baseSha}, got ${view.baseRefOid})`,
      );
    }
    markPrCreated(preview.branch, pin);
    return { url, preview };
  } finally {
    releasePrLock(lock);
  }
}
