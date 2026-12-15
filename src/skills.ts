import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Skill, SkillFrontmatter } from "@earendil-works/pi-coding-agent";
import { createSyntheticSourceInfo, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { agentSkillsDir, type AgentId } from "./agents.js";

function toBoolean(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "on" || v === "yes";
  }
  return false;
}

function skillFromFile(filePath: string, baseDir: string): Skill | null {
  const content = readFileSync(filePath, "utf8");
  const { frontmatter } = parseFrontmatter<SkillFrontmatter>(content);
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return null;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!name || !description) return null;
  return {
    name,
    description,
    filePath,
    baseDir,
    sourceInfo: createSyntheticSourceInfo(filePath, { source: "haqi-harness" }),
    disableModelInvocation: toBoolean(frontmatter["disable-model-invocation"]),
  };
}

/**
 * Load ONLY the given agent's skills from <harness>/skills/<agent>/.
 * Each skill is a <name>/SKILL.md directory or the top-level SKILL.md file.
 * Main loads its exclusive task-routing skill (no specialist skills).
 * No global (~/.pi/agent) or target-project skills are ever scanned here.
 */
export function loadAgentSkills(agentId: AgentId): Skill[] {
  const dir = agentSkillsDir(agentId);
  if (!dir || !existsSync(dir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const candidates: Skill[] = [];
  for (const entry of entries) {
    try {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        const skillMd = join(full, "SKILL.md");
        if (!existsSync(skillMd)) continue;
        const skill = skillFromFile(skillMd, full);
        if (skill) candidates.push(skill);
      } else if (st.isFile() && entry === "SKILL.md") {
        const skill = skillFromFile(full, dir);
        if (skill) candidates.push(skill);
      }
    } catch {
      continue;
    }
  }
  candidates.sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0,
  );
  const seen = new Set<string>();
  return candidates.filter((s) => {
    if (seen.has(s.name)) return false;
    seen.add(s.name);
    return true;
  });
}

export interface SkillInventoryEntry {
  agent: string;
  name: string;
  description: string;
  path: string;
  disableModelInvocation?: boolean;
}

export function skillInventory(): SkillInventoryEntry[] {
  const out: SkillInventoryEntry[] = [];
  for (const agent of ["main", "pstack", "matt", "karpathy"] as AgentId[]) {
    for (const s of loadAgentSkills(agent)) {
      out.push({ agent, name: s.name, description: s.description, path: s.filePath, disableModelInvocation: s.disableModelInvocation });
    }
  }
  return out;
}
