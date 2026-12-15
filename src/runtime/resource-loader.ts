import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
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

/** Canonical path via realpath when possible; falls back to lexical resolve. */
function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isSameOrInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(prefix);
}

function safeStat(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

/**
 * Read at most `maxBytes` from a regular file; null on any error (e.g. EACCES).
 * TOCTOU-hardened: opened with O_NOFOLLOW where available (a symlinked
 * context file fails the open), then fstatSync(fd) re-verifies on the open
 * handle that it is a regular file within the size bound — a path swapped
 * between the caller's stat/canonical checks and this open is rejected.
 */
function readBounded(file: string, maxBytes = 64 * 1024): string | null {
  let fd: number | undefined;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(file, flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytes).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Walk boundary: never read context files from the home directory or any
 * directory above it, and never from (or above, when starting inside) the
 * isolated agent dir.
 */
function isContextWalkBoundary(dir: string): boolean {
  const canonicalDir = canonical(dir);
  const home = canonical(homedir());
  // At or above ~: stop before reading ~/AGENTS.md etc. (global-context leak).
  if (isSameOrAncestor(canonicalDir, home)) return true;
  const agentDir = canonical(PATHS.agentDir);
  // At or inside the isolated agent dir: never read its context files.
  if (isSameOrInside(canonicalDir, agentDir)) return true;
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
  const collected: Array<{ path: string; content: string; depth: number }> = [];
  const home = canonical(homedir());
  const agentDir = canonical(PATHS.agentDir);
  // Canonical start so a symlinked target (e.g. into agentDir or ~) is
  // boundary-checked at its real location, not its textual one.
  let dir = canonical(targetCwd);
  let depth = 0;
  // True only when a meaningful boundary stopped the walk: a .git repo
  // root, the home directory itself, or the agentDir subtree. Reaching the
  // filesystem root (which is merely an ancestor of ~) does NOT count.
  let foundBoundary = false;
  let reachedRootWithoutBoundary = false;
  while (collected.length < maxFiles) {
    if (isContextWalkBoundary(dir)) {
      foundBoundary = dir === home || isSameOrInside(dir, agentDir);
      // A strict ancestor of ~ (only possible at/near "/") stopped the walk
      // without a meaningful boundary: treat like reaching the root.
      if (!foundBoundary) reachedRootWithoutBoundary = true;
      break;
    }
    for (const name of ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]) {
      const p = join(dir, name);
      const st = safeStat(p);
      // Regular files only: directories/FIFOs named AGENTS.md are skipped
      // (statSync on them does not block; openSync on a FIFO would).
      if (!st || !st.isFile()) continue;
      const realFile = canonical(p);
      // The file must really live in the directory being scanned.
      // Symlinks escaping it (into agentDir, ~, elsewhere) are skipped.
      if (dirname(realFile) !== dir) continue;
      if (isSameOrInside(realFile, agentDir)) continue;
      const content = readBounded(realFile);
      if (content === null) continue;
      collected.push({ path: p, content: content.slice(0, maxChars), depth });
      break;
    }
    // Include the git repo root, then stop ascending past the repo boundary.
    // `.git` may be a directory (normal clone) or a file (worktree/submodule).
    // lstat (not stat/exists): a dangling `.git` symlink still counts.
    let hasGitMarker = false;
    try {
      lstatSync(join(dir, ".git"));
      hasGitMarker = true;
    } catch {
      hasGitMarker = false;
    }
    if (hasGitMarker) {
      foundBoundary = true;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      reachedRootWithoutBoundary = !foundBoundary;
      break;
    }
    dir = parent;
    depth++;
  }
  const kept = reachedRootWithoutBoundary && !foundBoundary ? collected.filter((f) => f.depth === 0) : collected;
  return kept.map((f) => ({ path: f.path, content: f.content }));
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
    // Sliced copies: callers must not be able to mutate loader state
    // through the returned arrays.
    getSkills: () => ({ skills: skills.slice(), diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: contextFiles.slice() }),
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
