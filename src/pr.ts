import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
}

export async function previewPr(record: WorkflowRecord): Promise<PrPreview> {
  const cwd = record.targetCwd;
  const blockers: string[] = [];

  const isRepo = (await git(cwd, ["rev-parse", "--is-inside-work-tree"])).ok;
  if (!isRepo) blockers.push("target is not a git repository");
  if (!(await git(cwd, ["remote", "get-url", "origin"])).ok) blockers.push("no git remote 'origin'");

  const branchRes = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.out || "(unknown)";
  if (branchRes.ok && branchRes.out === "HEAD") blockers.push("detached HEAD (no branch checked out)");

  const targetBranch = process.env.HAQI_PR_BASE?.trim() || "main";
  const baseInvalid = targetBranch.startsWith("-");
  if (baseInvalid) blockers.push(`invalid base branch "${targetBranch}": must not start with "-"`);
  if (targetBranch === branch) blockers.push(`base branch "${targetBranch}" must differ from head branch "${branch}"`);

  // Fresh working-tree state (never trust record.changedFiles for the preview).
  const statusRes = await gitRaw(cwd, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  const statusFiles = statusRes.ok ? parsePorcelainZ(statusRes.out) : [];
  const dirty = statusRes.ok && statusFiles.length > 0;
  if (dirty) blockers.push("uncommitted changes present (dirty working tree)");

  // Diff vs base: `<base>...HEAD`, falling back to the merge-base of base and HEAD.
  async function diffAgainstBase(args: string[]): Promise<{ ok: boolean; out: string }> {
    const first = await git(cwd, ["diff", ...args, `${targetBranch}...HEAD`]);
    if (first.ok) return first;
    const mergeBase = await git(cwd, ["merge-base", targetBranch, "HEAD"]);
    if (!mergeBase.ok || !mergeBase.out) return first;
    return git(cwd, ["diff", ...args, `${mergeBase.out}...HEAD`]);
  }
  let diffstat = "";
  let diffFiles: string[] = [];
  let diffOk = false;
  if (!baseInvalid) {
    const statRes = await diffAgainstBase(["--stat"]);
    diffOk = statRes.ok;
    diffstat = statRes.ok ? statRes.out : "";
    const nameRes = await diffAgainstBase(["--name-only"]);
    diffOk = diffOk && nameRes.ok;
    diffFiles = nameRes.ok ? nameRes.out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  }
  if (isRepo && !baseInvalid && !diffOk) {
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

  const browserWarrantedNow =
    Boolean(record.config?.browserVerificationWarranted) || browserWarranted(changedFiles, record.task ?? "");
  if (browserWarrantedNow && record.browser?.status === "failed") {
    blockers.push(`browser verification failed when warranted: ${record.browser.reason}`);
  }

  return {
    branch,
    targetBranch,
    changedFiles,
    diffstat,
    title: (record.task ?? "").slice(0, 80),
    body: [
      `## Summary`, record.report ?? record.task, ``, `## Verification`, ...checks.map((c) => `- ${c.name}: ${c.status} — ${(c.detail ?? "").split("\n")[0]}`),
      record.browser ? `- browser: ${record.browser.status} — ${record.browser.reason}` : `- browser: not warranted`,
      ``, `Harness workflow: ${record.id} (agent: ${record.agent}).`,
    ].join("\n"),
    ready: blockers.length === 0,
    blockers,
  };
}

/**
 * Create a PR. Requires explicit authorization: record.config.prAuthorized must be true
 * (set only by `haqi pr --yes` or interactive confirmation). Throws otherwise.
 * The caller (cli) is responsible for clearing prAuthorized afterwards.
 */
export async function createPr(record: WorkflowRecord): Promise<{ url: string; preview: PrPreview }> {
  if (record.config?.prAuthorized !== true) {
    throw new Error("PR creation is not authorized for this workflow. Run `haqi pr` to preview, then `haqi pr --yes` to authorize.");
  }
  // Re-verify immediately before pushing: the tree/branch may have changed since preview.
  const preview = await previewPr(record);
  if (!preview.ready) throw new Error(`Not ready to create PR: ${preview.blockers.join("; ")}`);
  const cwd = record.targetCwd;
  const push = await git(cwd, ["push", "-u", "origin", `HEAD:refs/heads/${preview.branch}`]);
  if (!push.ok) throw new Error(`git push failed: ${push.out}`);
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
  return { url, preview };
}
