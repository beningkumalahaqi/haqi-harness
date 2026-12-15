import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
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

function warnSkipSkill(filePath: string, reason: string): void {
  console.error(`[skills] skipping skill at ${filePath}: ${reason}`);
}

function readSkillContent(filePath: string): string | null {
  // lstat (not stat): symlinked SKILL.md files are rejected outright, and
  // oversize files are skipped before being read into memory.
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) {
    warnSkipSkill(filePath, "symlinked SKILL.md rejected");
    return null;
  }
  if (!st.isFile()) {
    warnSkipSkill(filePath, "not a regular file");
    return null;
  }
  if (st.size > MAX_SKILL_BYTES) {
    warnSkipSkill(filePath, `oversize (${st.size} bytes > ${MAX_SKILL_BYTES} bytes)`);
    return null;
  }
  // Bounded read on an O_NOFOLLOW fd: a swap/growth after lstat can neither
  // escape via a symlink nor read past the cap.
  let fd: number | undefined;
  try {
    const consts = constants as unknown as Record<string, unknown>;
    const noFollow = consts["O_NOFOLLOW"];
    // O_NONBLOCK: a regular->FIFO swap after lstat must not hang the open;
    // the fstat isFile recheck below then rejects the FIFO.
    const nonBlock = consts["O_NONBLOCK"];
    let flags = constants.O_RDONLY;
    if (typeof noFollow === "number") flags |= noFollow;
    if (typeof nonBlock === "number") flags |= nonBlock;
    fd = openSync(filePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      warnSkipSkill(filePath, "not a regular file");
      return null;
    }
    if (fst.size > MAX_SKILL_BYTES) {
      warnSkipSkill(filePath, `oversize (${fst.size} bytes > ${MAX_SKILL_BYTES} bytes)`);
      return null;
    }
    const buf = Buffer.alloc(MAX_SKILL_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > MAX_SKILL_BYTES) {
      warnSkipSkill(filePath, `oversize (>${MAX_SKILL_BYTES} bytes)`);
      return null;
    }
    return buf.subarray(0, offset).toString("utf8");
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    warnSkipSkill(filePath, `cannot read (${typeof code === "string" ? code : "error"})`);
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore close failures */
      }
    }
  }
}

function skillFromFile(filePath: string, baseDir: string): Skill | null {
  const content = readSkillContent(filePath);
  if (content === null) return null;
  const { frontmatter } = parseFrontmatter<SkillFrontmatter>(content);
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    warnSkipSkill(filePath, "missing or invalid frontmatter");
    return null;
  }
  const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
  const rawDescription = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!name) {
    warnSkipSkill(filePath, "missing skill name");
    return null;
  }
  if (name.length > MAX_NAME_LENGTH) {
    warnSkipSkill(filePath, `skill name too long (${name.length} > ${MAX_NAME_LENGTH} chars): ${name.slice(0, 32)}`);
    return null;
  }
  if (!SKILL_NAME_RE.test(name)) {
    warnSkipSkill(filePath, `invalid skill name "${name}" (must match ${SKILL_NAME_RE.source})`);
    return null;
  }
  if (!rawDescription) {
    warnSkipSkill(filePath, "missing skill description");
    return null;
  }
  // Truncate by code point so a surrogate pair is never split at the boundary.
  const descriptionPoints = Array.from(rawDescription);
  const description =
    descriptionPoints.length > MAX_DESCRIPTION_LENGTH
      ? descriptionPoints.slice(0, MAX_DESCRIPTION_LENGTH).join("")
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
    const foldKey = s.name.toLowerCase();
    if (seen.has(foldKey)) {
      console.error(`[skills] duplicate skill "${s.name}" at ${s.filePath} dropped (keeping first occurrence)`);
      return false;
    }
    seen.add(foldKey);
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
