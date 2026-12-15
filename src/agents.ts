import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./paths.js";

export type AgentId = "main" | "pstack" | "matt" | "karpathy";
export type SpecialistId = Exclude<AgentId, "main">;

/** Reasoning levels accepted by the Pi SDK (`thinkingLevel`). */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

/**
 * Validate a user-supplied level (e.g. HAQI_THINKING). Invalid/empty values
 * silently fall back to the agent default.
 */
export function parseThinkingLevel(value: string | undefined, fallback: ThinkingLevel): ThinkingLevel {
  if (!value) return fallback;
  const normalized = value.trim().toLowerCase();
  return isThinkingLevel(normalized) ? normalized : fallback;
}

export interface AgentDef {
  id: AgentId;
  displayName: string;
  role: string;
  promptFile: string; // agents/<id>.md (fallback inline if missing)
  skillsSubdir: string | null; // skills/<subdir>; null = no skills
  sourceRepo: string;
  defaultRequirePlanApproval: boolean;
  tddExpected: boolean;
  defaultThinking: ThinkingLevel;
  sourceNote: string;
}

export const AGENTS: Record<AgentId, AgentDef> = {
  main: {
    id: "main",
    displayName: "Main",
    role: "Orchestrator and task router. Never implements; routes to exactly one specialist by default.",
    promptFile: "main.md",
    skillsSubdir: "main",
    sourceRepo: "— (harness-owned)",
    defaultRequirePlanApproval: false,
    tddExpected: false,
    defaultThinking: "medium",
    sourceNote: "Harness-owned. Exactly one Main-only skill: task-routing (skills/main/task-routing). Never loads specialist skills; specialists never load this.",
  },
  pstack: {
    id: "pstack",
    displayName: "Pstack",
    role: "Autonomous engineering workflow specialist for large, complex, multi-stage work.",
    promptFile: "pstack.md",
    skillsSubdir: "pstack",
    sourceRepo: "https://github.com/painhardcore/pstack",
    defaultRequirePlanApproval: true,
    tddExpected: true,
    defaultThinking: "high",
    sourceNote: "Selected subset (35) of 53 upstream skills; vendored copy in vendor/pstack.",
  },
  matt: {
    id: "matt",
    displayName: "Matt",
    role: "Disciplined TDD and engineering specialist for normal features and behavior changes.",
    promptFile: "matt.md",
    skillsSubdir: "matt",
    sourceRepo: "https://github.com/mattpocock/skills",
    defaultRequirePlanApproval: true,
    tddExpected: true,
    defaultThinking: "medium",
    sourceNote: "Selected subset (11) from skills/engineering; vendored copy in vendor/matt-skills.",
  },
  karpathy: {
    id: "karpathy",
    displayName: "Karpathy",
    role: "Minimalist, focused implementation specialist for small, low-risk changes.",
    promptFile: "karpathy.md",
    skillsSubdir: "karpathy",
    sourceRepo: "https://github.com/multica-ai/andrej-karpathy-skills",
    defaultRequirePlanApproval: false,
    tddExpected: false,
    defaultThinking: "low",
    sourceNote: "Single community skill karpathy-guidelines (no LICENSE file in upstream repo; MIT declared in SKILL.md frontmatter).",
  },
};

export const SPECIALISTS: SpecialistId[] = ["pstack", "matt", "karpathy"];

export function getAgent(id: string): AgentDef {
  if (!Object.hasOwn(AGENTS, id)) throw new Error(`Unknown agent "${id}". Known: ${Object.keys(AGENTS).join(", ")}`);
  const def = AGENTS[id as AgentId];
  if (!def) throw new Error(`Unknown agent "${id}". Known: ${Object.keys(AGENTS).join(", ")}`);
  return def;
}

export function loadAgentPrompt(id: AgentId): string {
  const def = getAgent(id);
  const file = join(PATHS.agentsDir, def.promptFile);
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  return `You are the ${def.displayName} agent. ${def.role}`;
}

/** Directory containing this agent's skills, or null when an agent has none. */
export function agentSkillsDir(id: AgentId): string | null {
  const def = getAgent(id);
  return def.skillsSubdir ? join(PATHS.skillsDir, def.skillsSubdir) : null;
}
