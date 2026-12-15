import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./paths.js";
import type { WorkflowRecord } from "./workflow-state.js";

function git(cwd: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) =>
    execFile("git", ["-C", cwd, ...args], { timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.trim() }),
    ),
  );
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
  const branchRes = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.out || "(unknown)";
  const diffstat = (await git(cwd, ["diff", "--stat", "HEAD"])).out;
  const blockers: string[] = [];
  if (!(await git(cwd, ["rev-parse", "--is-inside-work-tree"])).ok) blockers.push("target is not a git repository");
  if (!(await git(cwd, ["remote", "get-url", "origin"])).ok) blockers.push("no git remote 'origin'");
  if (record.checks.some((c) => c.status === "failed")) blockers.push("verification checks failed — resolve before PR");
  if (!record.plan && record.config.mode === "implement") blockers.push("no plan recorded for this workflow");
  return {
    branch,
    targetBranch: process.env.HAQI_PR_BASE ?? "main",
    changedFiles: record.changedFiles,
    diffstat,
    title: record.task.slice(0, 80),
    body: [
      `## Summary`, record.report ?? record.task, ``, `## Verification`, ...record.checks.map((c) => `- ${c.name}: ${c.status} — ${c.detail.split("\n")[0]}`),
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
 */
export async function createPr(record: WorkflowRecord): Promise<{ url: string; preview: PrPreview }> {
  if (!record.config.prAuthorized) {
    throw new Error("PR creation is not authorized for this workflow. Run `haqi pr` to preview, then `haqi pr --yes` to authorize.");
  }
  const preview = await previewPr(record);
  if (!preview.ready) throw new Error(`Not ready to create PR: ${preview.blockers.join("; ")}`);
  const cwd = record.targetCwd;
  const push = await git(cwd, ["push", "-u", "origin", "HEAD"]);
  if (!push.ok) throw new Error(`git push failed: ${push.out}`);
  const bodyFile = join(PATHS.logsDir, `${record.id}-pr-body.md`);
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
