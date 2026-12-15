import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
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

const MAX_SKILL_BYTES = 256 * 1024;
const MAX_NAME_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 2000;
const SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function skillFromFile(filePath: string, baseDir: string): Skill | null {
  // lstat (not stat): symlinked SKILL.md files are rejected outright, and
  // oversize files are skipped before being read into memory.
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SKILL_BYTES) return null;
  const content = readFileSync(filePath, "utf8");
  const { frontmatter } = parseFrontmatter<SkillFrontmatter>(content);
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return null;
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const rawDescription = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!name || name.length > MAX_NAME_LENGTH || !SKILL_NAME_RE.test(name) || !rawDescription) return null;
  const description =
    rawDescription.length > MAX_DESCRIPTION_LENGTH
      ? rawDescription.slice(0, MAX_DESCRIPTION_LENGTH)
      : rawDescription;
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
      // lstat: symlinked skill dirs/files are skipped entirely, so a skill
      // can never escape the agent skills directory via a link.
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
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
    if (seen.has(s.name)) {
      console.error(`[skills] duplicate skill "${s.name}" at ${s.filePath} dropped (keeping first occurrence)`);
      return false;
    }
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
