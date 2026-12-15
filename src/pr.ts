import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserWarranted } from "./browser.js";
import { PATHS } from "./paths.js";
import type { WorkflowRecord } from "./workflow-state.js";

function gitRaw(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; errOut: string }> {
  return new Promise((resolve) =>
    execFile("git", ["-C", cwd, ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: stdout ?? "", errOut: stderr ?? "" }),
    ),
  );
}

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return gitRaw(cwd, args).then(({ ok, out, errOut }) => ({ ok, out: `${out}${errOut}`.trim() }));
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

/** `git ls-remote origin <refs...>` → ref → SHA map (empty on any failure). */
async function lsRemoteRefs(cwd: string, refs: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const res = await gitRaw(cwd, ["ls-remote", "origin", ...refs]);
  if (!res.ok) return map;
  for (const line of res.out.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[0] && parts[1]) map.set(parts[1], parts[0]);
  }
  return map;
}

const PR_LOCK_TIMEOUT_MS = 5_000;
const PR_LOCK_STALE_MS = 120_000;

function prLockPaths(branch: string): { lockPath: string; donePath: string } {
  const safeBranch = branch.replace(/[^A-Za-z0-9_-]/g, "_");
  return {
    lockPath: join(PATHS.logsDir, `pr-${safeBranch}.lock`),
    donePath: join(PATHS.logsDir, `pr-${safeBranch}.done`),
  };
}

interface PrLock {
  fd: number;
  lockPath: string;
  token: string;
}

/**
 * Cross-process claim for push+gh, keyed by branch. The in-memory
 * `prAuthorized` consume in createPr only serializes callers sharing one
 * record object; separate `haqi pr --yes` processes each load their own
 * copy and both set it true locally. This exclusive `wx` lockfile (5s
 * acquire timeout, lockfiles older than 120s broken as stale — PR creation
 * is far shorter than that) serializes them so only one reaches `gh`.
 * A post-success done-marker (pin SHA + timestamp) additionally stops a
 * second process that acquires the lock right after the winner releases
 * it from issuing a duplicate `gh pr create` for the same pin.
 */
async function acquirePrLock(branch: string): Promise<PrLock> {
  mkdirSync(PATHS.logsDir, { recursive: true });
  const { lockPath } = prLockPaths(branch);
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + PR_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, `${token}\n`);
      return { fd, lockPath, token };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > PR_LOCK_STALE_MS) {
        rmSync(lockPath, { force: true }); // stale lock from a dead creator: break it
        continue;
      }
    } catch {
      continue; // lock vanished between open and stat: retry immediately
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${PR_LOCK_TIMEOUT_MS}ms acquiring PR lock for branch "${branch}"; another PR creation for this branch may be in progress.`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

function releasePrLock(lock: PrLock): void {
  try {
    closeSync(lock.fd);
  } catch {
    /* already closed */
  }
  try {
    // Only remove our own lock (a stale-break may have replaced it).
    if (readFileSync(lock.lockPath, "utf8").startsWith(lock.token)) rmSync(lock.lockPath, { force: true });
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
 * Best-effort post-create verification: `gh pr view --json headRefOid`.
 * Returns the observed head OID, or null when the view is unavailable /
 * unparseable (callers ignore null — only a concrete mismatch is fatal).
 */
async function ghPrHeadOid(cwd: string, url: string): Promise<string | null> {
  const out = await new Promise<string | null>((resolve) => {
    try {
      execFile("gh", ["pr", "view", url, "--json", "headRefOid,baseRefOid"], { cwd, timeout: 30_000 }, (err, stdout) =>
        resolve(err ? null : (stdout ?? "")),
      );
    } catch {
      resolve(null);
    }
  });
  if (!out) return null;
  try {
    const parsed = JSON.parse(out) as { headRefOid?: unknown };
    return typeof parsed.headRefOid === "string" && parsed.headRefOid ? parsed.headRefOid : null;
  } catch {
    return null;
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
  const baseInvalid = targetBranch.startsWith("-");
  if (baseInvalid) blockers.push(`invalid base branch "${targetBranch}": must not start with "-"`);
  if (targetBranch === branch) blockers.push(`base branch "${targetBranch}" must differ from head branch "${branch}"`);

  // Fresh working-tree state (never trust record.changedFiles for the preview).
  const statusRes = await gitRaw(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const statusFiles = statusRes.ok ? parsePorcelainZ(statusRes.out) : [];
  const dirty = statusRes.ok && statusFiles.length > 0;
  if (dirty) blockers.push("uncommitted changes present (dirty working tree)");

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
      if (!fetched.ok) blockers.push(`could not fetch origin ${targetBranch}`);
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
  // re-verify once to record them.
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
      const treeRes = await gitRaw(cwd, ["status", "--porcelain"]);
      const signature = treeRes.ok
        ? createHash("sha256")
            .update(
              treeRes.out
                .split("\n")
                .filter((line) => line.length > 0)
                .sort()
                .join("\n"),
            )
            .digest("hex")
        : null;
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
 * `gh`, and the created PR's head OID is verified afterwards (detection:
 * `gh` resolves branch names server-side, so a race there can only be
 * detected and reported, not fully prevented).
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
    const remoteRefs = await lsRemoteRefs(cwd, [headRef, baseRef]);
    if (remoteRefs.get(headRef) !== pin) {
      throw new Error(
        `remote branch "${preview.branch}" moved after push (expected ${pin}, got ${remoteRefs.get(headRef) ?? "(missing)"}); re-run preview`,
      );
    }
    if (!preview.baseSha) throw new Error("could not resolve base SHA during PR creation; re-run preview");
    if (remoteRefs.get(baseRef) !== preview.baseSha) {
      throw new Error(
        `base branch "${preview.targetBranch}" moved after preview (expected ${preview.baseSha}, got ${remoteRefs.get(baseRef) ?? "(missing)"}); re-run preview`,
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
    markPrCreated(preview.branch, pin);

    // Post-create detection only: if gh view is unavailable/unparseable we
    // ignore it; a concrete head-OID mismatch means the remote branch moved
    // between push and creation and the PR contains the wrong commit.
    const observedHead = await ghPrHeadOid(cwd, url);
    if (observedHead !== null && observedHead !== pin) {
      throw new Error(`PR head moved after creation; close and re-check (expected ${pin}, got ${observedHead})`);
    }
    return { url, preview };
  } finally {
    releasePrLock(lock);
  }
}
