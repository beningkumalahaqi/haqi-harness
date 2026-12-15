import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createExtensionRuntime, type ResourceLoader, type Skill } from "@earendil-works/pi-coding-agent";
import { loadAgentPrompt, type AgentId } from "../agents.js";
import { PATHS } from "../paths.js";
import { loadAgentSkills } from "../skills.js";
import type { Phase } from "./runner-types.js";

/** True when `dir` is `boundary` itself or one of its ancestors. */
function isSameOrAncestor(dir: string, boundary: string): boolean {
  if (dir === boundary) return true;
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  return boundary.startsWith(prefix);
}

/**
 * Walk boundary: never read context files from the home directory or any
 * directory above it, and never from (or above, when starting inside) the
 * isolated agent dir.
 */
function isContextWalkBoundary(dir: string): boolean {
  const home = resolve(homedir());
  // At or above ~: stop before reading ~/AGENTS.md etc. (global-context leak).
  if (isSameOrAncestor(dir, home)) return true;
  const agentDir = resolve(PATHS.agentDir);
  // At or inside the isolated agent dir: never read its context files.
  if (dir === agentDir || dir.startsWith(agentDir.endsWith(sep) ? agentDir : agentDir + sep)) return true;
  return false;
}

/**
 * Target-project context files (AGENTS.md / CLAUDE.md walking up from the target cwd).
 * Deliberately EXCLUDES <agentDir>/AGENTS.md and any ~/.pi resources. Bounded size.
 *
 * Semantics: nearest-first — the target cwd's file (if any) comes first, then
 * each ancestor's, until `maxFiles` is reached. Ascending stops after the
 * first directory containing `.git` (that directory is still included), and
 * never ascends into/above the home directory or the isolated agent dir.
 */
export function loadTargetContextFiles(targetCwd: string, maxFiles = 3, maxChars = 20_000): Array<{ path: string; content: string }> {
  const out: Array<{ path: string; content: string }> = [];
  let dir = resolve(targetCwd);
  while (out.length < maxFiles) {
    if (isContextWalkBoundary(dir)) break;
    for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]) {
      const p = join(dir, name);
      if (existsSync(p)) {
        out.push({ path: p, content: readFileSync(p, "utf8").slice(0, maxChars) });
        break;
      }
    }
    // Include the git repo root, then stop ascending past the repo boundary.
    if (existsSync(join(dir, ".git"))) break;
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
 * - skills: only the routed agent's selected skills (main: only its exclusive task-routing skill)
 * - system prompt: agent prompt + phase instruction + target context files only
 * - agents files: target context files only (never ~/.pi/agent/AGENTS.md)
 *
 * The extension runtime is created once and reused. `reload()` re-reads the
 * agent skills, target context files and the derived system prompt.
 */
export function createIsolatedResourceLoader(opts: {
  agentId: AgentId;
  targetCwd: string;
  phase: Phase;
}): ResourceLoader & { skills: Skill[] } {
  const extensionRuntime = createExtensionRuntime();

  const buildSystemPrompt = (contextFiles: Array<{ path: string; content: string }>): string => {
    const contextText = contextFiles.map((f) => `# Context file: ${f.path}\n${f.content}`).join("\n\n");
    return [loadAgentPrompt(opts.agentId), PHASE_INSTRUCTIONS[opts.phase], contextText]
      .filter(Boolean)
      .join("\n\n---\n\n");
  };

  let skills = loadAgentSkills(opts.agentId);
  let contextFiles = loadTargetContextFiles(opts.targetCwd);
  let systemPrompt = buildSystemPrompt(contextFiles);

  const loader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }),
    getSkills: () => ({ skills, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: contextFiles }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {
      skills = loadAgentSkills(opts.agentId);
      contextFiles = loadTargetContextFiles(opts.targetCwd);
      systemPrompt = buildSystemPrompt(contextFiles);
    },
  };

  const result = loader as ResourceLoader & { skills: Skill[] };
  // Live view so `result.skills` tracks reloads instead of a stale snapshot.
  Object.defineProperty(result, "skills", {
    enumerable: true,
    get: () => skills,
  });
  return result;
}
