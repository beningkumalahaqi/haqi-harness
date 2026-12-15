import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { createSyntheticSourceInfo } from "@earendil-works/pi-coding-agent";
import { agentSkillsDir, type AgentId } from "./agents.js";

function parseFrontmatter(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const m = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      try {
        v = v.startsWith('"') ? JSON.parse(v) : v.slice(1, -1);
      } catch {
        v = v.slice(1, -1);
      }
    }
    out[kv[1]] = v;
  }
  return out;
}

function skillFromFile(filePath: string, baseDir: string, fallbackName: string): Skill {
  const content = readFileSync(filePath, "utf8");
  const fm = parseFrontmatter(content);
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    name: fm["name"] || fallbackName,
    description: fm["description"] || heading || fallbackName,
    filePath,
    baseDir,
    sourceInfo: createSyntheticSourceInfo(filePath, { source: "haqi-harness" }),
    disableModelInvocation: fm["disable-model-invocation"] === "true",
  };
}

/**
 * Load ONLY the given agent's skills from <harness>/skills/<agent>/.
 * Main returns []. No global (~/.pi/agent) or target-project skills are ever scanned here.
 */
export function loadAgentSkills(agentId: AgentId): Skill[] {
  const dir = agentSkillsDir(agentId);
  if (!dir || !existsSync(dir)) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      const skillMd = join(full, "SKILL.md");
      if (existsSync(skillMd)) skills.push(skillFromFile(skillMd, full, entry));
    } else if (entry === "SKILL.md" || entry.endsWith(".md")) {
      skills.push(skillFromFile(full, dir, entry.replace(/\.md$/, "")));
    }
  }
  return skills;
}

export interface SkillInventoryEntry {
  agent: string;
  name: string;
  description: string;
  path: string;
}

export function skillInventory(): SkillInventoryEntry[] {
  const out: SkillInventoryEntry[] = [];
  for (const agent of ["main", "pstack", "matt", "karpathy"] as AgentId[]) {
    for (const s of loadAgentSkills(agent)) {
      out.push({ agent, name: s.name, description: s.description, path: s.filePath });
    }
  }
  return out;
}
