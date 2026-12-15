import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createExtensionRuntime, type ResourceLoader, type Skill } from "@earendil-works/pi-coding-agent";
import { loadAgentPrompt, type AgentId } from "../agents.js";
import { loadAgentSkills } from "../skills.js";
import type { Phase } from "./runner-types.js";

/**
 * Target-project context files (AGENTS.md / CLAUDE.md walking up from the target cwd).
 * Deliberately EXCLUDES <agentDir>/AGENTS.md and any ~/.pi resources. Bounded size.
 */
export function loadTargetContextFiles(targetCwd: string, maxFiles = 3, maxChars = 20_000): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  let dir = resolve(targetCwd);
  while (out.length < maxFiles) {
    for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]) {
      const p = join(dir, name);
      if (existsSync(p)) {
        out.push({ path: p, content: readFileSync(p, "utf8").slice(0, maxChars) });
        break;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

const PHASE_INSTRUCTIONS: Record<Phase, string> = {
  investigate:
    "PHASE: investigate (READ-ONLY). Inspect the codebase, docs and conventions relevant to the task. Do not edit files. Report affected files/components, risks, and open questions.",
  plan:
    "PHASE: plan (READ-ONLY). Produce a concise plan: objective, acceptance criteria, affected components, relevant tests, risks. Do not edit implementation files in this phase.",
  implement:
    "PHASE: implement. Implement the approved plan with the smallest correct change. For behavior changes follow TDD where sensible (failing test first). Run relevant checks. Do NOT create a PR, push, merge or deploy — stop and report for manual review.",
};

/**
 * Isolated ResourceLoader (SDK full-control pattern):
 * - extensions/prompts/themes: always empty (no global extension can load)
 * - skills: only the routed agent's selected skills (main: none)
 * - system prompt: agent prompt + phase instruction + target context files only
 * - agents files: target context files only (never ~/.pi/agent/AGENTS.md)
 */
export function createIsolatedResourceLoader(opts: {
  agentId: AgentId;
  targetCwd: string;
  phase: Phase;
}): ResourceLoader & { skills: Skill[] } {
  const skills = loadAgentSkills(opts.agentId);
  const contextFiles = loadTargetContextFiles(opts.targetCwd);
  const contextText = contextFiles.map((f) => `# Context file: ${f.path}\n${f.content}`).join("\n\n");
  const systemPrompt = [loadAgentPrompt(opts.agentId), PHASE_INSTRUCTIONS[opts.phase], contextText]
    .filter(Boolean)
    .join("\n\n---\n\n");

  const loader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: contextFiles }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  return Object.assign(loader, { skills });
}
