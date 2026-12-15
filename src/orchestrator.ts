import { AGENTS, SPECIALISTS } from "./agents.js";
import { skillInventory } from "./skills.js";

export function agentsSummary(): string {
  const lines: string[] = [];
  for (const id of ["main", ...SPECIALISTS] as const) {
    const a = AGENTS[id];
    const skills = skillInventory().filter((s) => s.agent === id);
    lines.push(`${a.displayName} (${id})`);
    lines.push(`  role: ${a.role}`);
    lines.push(`  source: ${a.sourceRepo}`);
    lines.push(`  plan approval by default: ${a.defaultRequirePlanApproval}; TDD expected: ${a.tddExpected}`);
    lines.push(`  skills (${skills.length}): ${skills.map((s) => s.name).join(", ") || "(none)"}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export function skillsSummary(): string {
  const inv = skillInventory();
  const lines = inv.map((s) => `[${s.agent}] ${s.name} — ${s.description}`);
  lines.push("", `Total: ${inv.length} skills across ${new Set(inv.map((s) => s.agent)).size} agents (main loads only its exclusive task-routing skill).`);
  lines.push("Sources: skills/main ← harness-owned task-routing skill (Main only)");
  lines.push("         skills/pstack ← github.com/painhardcore/pstack (vendored in vendor/pstack)");
  lines.push("         skills/matt ← github.com/mattpocock/skills skills/engineering (vendored in vendor/matt-skills)");
  lines.push("         skills/karpathy ← github.com/multica-ai/andrej-karpathy-skills (vendored in vendor/karpathy-skills)");
  return lines.join("\n");
}

export function formatReview(record: import("./workflow-state.js").WorkflowRecord | null): string {
  if (!record) return "No workflow yet. Run: haqi run \"<task>\"";
  const L: string[] = [];
  L.push(`Workflow ${record.id} — state: ${record.state}`);
  L.push(`Agent: ${record.agent ?? "(unrouted)"} — ${record.routeReason}`);
  L.push(`Task: ${record.task}`);
  L.push(`Target: ${record.targetCwd}`);
  if (record.plan) L.push("", "## Plan", record.plan);
  if (record.report) L.push("", "## Specialist report", record.report);
  L.push("", "## Changed files", record.changedFiles.length ? record.changedFiles.map((f) => `- ${f}`).join("\n") : "(none detected — not a git repo or no changes)");
  L.push("", "## Checks");
  if (!record.checks.length) L.push("(none run)");
  for (const c of record.checks) L.push(`- ${c.name}: ${c.status}${c.command ? ` (${c.command})` : ""} — ${c.detail.split("\n")[0]}`);
  if (record.browser) L.push("", `## Browser verification: ${record.browser.status} — ${record.browser.reason}`);
  if (record.prUrl) L.push("", `## PR: ${record.prUrl}`);
  if (record.error) L.push("", `## Error: ${record.error}`);
  L.push("", "## History", record.history.map((h) => `- ${h.at} ${h.state}${h.note ? ` — ${h.note}` : ""}`).join("\n"));
  if (record.state === "awaiting_manual_review") {
    if (record.config.mode === "plan") {
      L.push("", "STOPPED: plan-only run. No implementation was made and no PR will be created. Next: review the plan above, then start a new task with `haqi run \"<task>\"` if you want it implemented.");
    } else {
      L.push("", "STOPPED at manual review gate. Next: review the diff, then `haqi pr` (preview) / `haqi pr --yes` (create), or start a new task.");
    }
  }
  if (record.state === "awaiting_plan_approval") L.push("", "PAUSED for plan approval. Next: `haqi resume --approve-plan`.");
  return L.join("\n");
}
