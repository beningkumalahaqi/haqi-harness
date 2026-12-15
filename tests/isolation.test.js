import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Isolation (like workflow.test.js): HAQI_HOME must be set before any dist
// import is evaluated, so PATHS/state/logs/.pi-agent resolve to a temp dir.
const haqiHome = mkdtempSync(join(tmpdir(), "haqi-isolation-home-"));
process.env.HAQI_HOME = haqiHome;
after(() => rmSync(haqiHome, { recursive: true, force: true }));

const { loadAgentSkills } = await import("../dist/skills.js");
const { createIsolatedResourceLoader } = await import("../dist/runtime/resource-loader.js");

// Exact expected inventories (sorted). Generated from `node dist/cli.js skills`:
// main [task-routing], karpathy [karpathy-guidelines], matt = 11 names,
// pstack = 35 names (48 total).
const EXPECTED_SKILLS = {
  main: ["task-routing"],
  karpathy: ["karpathy-guidelines"],
  matt: [
    "ask-matt",
    "code-review",
    "codebase-design",
    "diagnosing-bugs",
    "domain-modeling",
    "grill-with-docs",
    "implement",
    "improve-codebase-architecture",
    "prototype",
    "research",
    "tdd",
  ],
  pstack: [
    "architect",
    "arena",
    "blast-radius",
    "create-verification-skill",
    "figure-it-out",
    "how",
    "interrogate",
    "maintain-verification-skill",
    "no-comments",
    "poteto-mode",
    "principle-attack-the-premise",
    "principle-boundary-discipline",
    "principle-build-the-lever",
    "principle-encode-lessons-in-structure",
    "principle-fix-root-causes",
    "principle-foundational-thinking",
    "principle-guard-the-context-window",
    "principle-laziness-protocol",
    "principle-minimize-reader-load",
    "principle-model-the-domain",
    "principle-outcome-oriented-execution",
    "principle-prove-it-works",
    "principle-sequence-verifiable-units",
    "principle-subtract-before-you-add",
    "principle-test-behavior-not-implementation",
    "principle-type-system-discipline",
    "recall",
    "show-me-your-work",
    "swarm",
    "tdd",
    "teach",
    "technical-writing",
    "typescript-best-practices",
    "unslop",
    "why",
  ],
};

function sortedNames(agent) {
  return loadAgentSkills(agent).map((s) => s.name).sort();
}

test("main loads exactly its exclusive task-routing skill (no specialist skills)", () => {
  const names = loadAgentSkills("main").map((s) => s.name);
  assert.deepEqual(names, ["task-routing"]);
  for (const specialistSkill of ["poteto-mode", "karpathy-guidelines", "code-review", "figure-it-out"]) {
    assert.equal(names.includes(specialistSkill), false);
  }
});

test("exact skill inventories per agent (hardcoded from `haqi skills`)", () => {
  assert.deepEqual(sortedNames("main"), EXPECTED_SKILLS.main);
  assert.deepEqual(sortedNames("karpathy"), EXPECTED_SKILLS.karpathy);
  assert.deepEqual(sortedNames("matt"), EXPECTED_SKILLS.matt);
  assert.deepEqual(sortedNames("pstack"), EXPECTED_SKILLS.pstack);
  assert.equal(EXPECTED_SKILLS.matt.length, 11);
  assert.equal(EXPECTED_SKILLS.pstack.length, 35);
});

test("skill inventories are pairwise disjoint except pstack/matt sharing {tdd, teach}", () => {
  const agents = ["main", "pstack", "matt", "karpathy"];
  const byAgent = Object.fromEntries(agents.map((a) => [a, sortedNames(a)]));
  for (let i = 0; i < agents.length; i++) {
    for (let j = i + 1; j < agents.length; j++) {
      const a = agents[i];
      const b = agents[j];
      const shared = byAgent[a].filter((x) => byAgent[b].includes(x));
      const allowed = new Set(
        (a === "pstack" && b === "matt") || (a === "matt" && b === "pstack") ? ["tdd", "teach"] : [],
      );
      for (const name of shared) {
        assert.ok(allowed.has(name), `${a} and ${b} must not share skill "${name}" (shared: ${shared.join(", ")})`);
      }
    }
  }
});

test("no SKILL.md is nested deeper than skills/<agent>/<name>/SKILL.md", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const skillsRoot = join(root, "skills");
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (entry === "SKILL.md") {
        found.push(relative(skillsRoot, full));
      }
    }
  };
  walk(skillsRoot);
  for (const rel of found) {
    const parts = rel.split(sep);
    assert.equal(
      parts.length,
      3,
      `SKILL.md nested deeper than skills/<agent>/<name>/SKILL.md: ${rel} (duplicate/nested skills must be deleted)`,
    );
    assert.equal(parts[2], "SKILL.md");
    assert.ok(["main", "pstack", "matt", "karpathy"].includes(parts[0]), `unexpected skills agent dir in ${rel}`);
  }
  assert.equal(found.length, 48, `expected exactly 48 SKILL.md files (1+35+11+1), found ${found.length}: ${found.join(", ")}`);
});

test("task-routing is exclusive to main (never exposed to specialists)", () => {
  for (const agent of ["pstack", "matt", "karpathy"]) {
    const names = loadAgentSkills(agent).map((s) => s.name);
    assert.equal(names.includes("task-routing"), false, `${agent} must not load task-routing`);
    const loader = createIsolatedResourceLoader({ agentId: agent, targetCwd: process.cwd(), phase: "plan" });
    assert.equal(loader.getSkills().skills.some((s) => s.name === "task-routing"), false);
  }
  const mainLoader = createIsolatedResourceLoader({ agentId: "main", targetCwd: process.cwd(), phase: "investigate" });
  assert.deepEqual(mainLoader.getSkills().skills.map((s) => s.name), ["task-routing"]);
});

test("each specialist loads only its own skills (no cross-contamination)", () => {
  const p = loadAgentSkills("pstack").map((s) => s.name);
  const m = loadAgentSkills("matt").map((s) => s.name);
  const k = loadAgentSkills("karpathy").map((s) => s.name);
  assert.ok(p.includes("poteto-mode"), "pstack has poteto-mode");
  assert.ok(m.includes("tdd"), "matt has tdd");
  assert.ok(k.includes("karpathy-guidelines"), "karpathy has guidelines");
  assert.equal(p.includes("karpathy-guidelines"), false);
  assert.equal(m.includes("poteto-mode"), false);
  assert.equal(k.includes("poteto-mode"), false);
  // no overlap between specialist inventories beyond the allowed {tdd, teach}
  assert.deepEqual(p.filter((x) => m.includes(x) && x !== "tdd" && x !== "teach"), []);
});

test("no skill comes from the global ~/.pi/agent directory", () => {
  const globalDir = homedir() + "/.pi/agent";
  for (const agent of ["main", "pstack", "matt", "karpathy"]) {
    for (const s of loadAgentSkills(agent)) {
      assert.equal(s.filePath.startsWith(globalDir), false, `${agent}/${s.name} leaked from global`);
    }
  }
});

test("isolated resource loader: empty extensions/prompts/themes, agent-only skills", () => {
  for (const agent of ["main", "pstack", "matt", "karpathy"]) {
    const loader = createIsolatedResourceLoader({ agentId: agent, targetCwd: process.cwd(), phase: "implement" });
    assert.deepEqual(loader.getExtensions().extensions, []);
    assert.deepEqual(loader.getPrompts().prompts, []);
    assert.deepEqual(loader.getThemes().themes, []);
    const names = loader.getSkills().skills.map((s) => s.name);
    assert.deepEqual(names, loadAgentSkills(agent).map((s) => s.name));
    assert.ok(loader.getSystemPrompt().length > 50);
  }
});

test("karpathy is not loaded with pstack/matt skills even in plan phase", () => {
  const loader = createIsolatedResourceLoader({ agentId: "karpathy", targetCwd: process.cwd(), phase: "plan" });
  const names = loader.getSkills().skills.map((s) => s.name);
  assert.deepEqual(names, ["karpathy-guidelines"]);
});

test("extensions/prompts/themes are empty in every phase (main + specialist)", () => {
  for (const agent of ["main", "matt"]) {
    for (const phase of ["investigate", "plan", "implement"]) {
      const loader = createIsolatedResourceLoader({ agentId: agent, targetCwd: process.cwd(), phase });
      assert.deepEqual(loader.getExtensions().extensions, [], `${agent}/${phase} extensions`);
      assert.deepEqual(loader.getPrompts().prompts, [], `${agent}/${phase} prompts`);
      assert.deepEqual(loader.getThemes().themes, [], `${agent}/${phase} themes`);
    }
  }
});

test("context loading: target AGENTS.md included, HOME and ~/.pi/agent sentinels excluded", () => {
  // Subprocess so HOME is a temp home evaluated by resource-loader's
  // homedir() boundary (the in-process HOME cannot be repointed safely).
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const loaderUrl = pathToFileURL(join(root, "dist", "runtime", "resource-loader.js")).href;
  const tmpRoot = mkdtempSync(join(tmpdir(), "haqi-ctx-"));
  try {
    const tempHome = join(tmpRoot, "home");
    const projectDir = join(tempHome, "project");
    const targetCwd = join(projectDir, "sub");
    const piAgentDir = join(tempHome, ".pi", "agent");
    mkdirSync(targetCwd, { recursive: true });
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(join(tempHome, "AGENTS.md"), "SENTINEL_HOME_CONTEXT");
    writeFileSync(join(piAgentDir, "AGENTS.md"), "SENTINEL_PI_AGENT_CONTEXT");
    writeFileSync(join(projectDir, "AGENTS.md"), "SENTINEL_TARGET_CONTEXT");
    const script = [
      `const { createIsolatedResourceLoader } = await import(process.env.HAQI_TEST_LOADER);`,
      `const loader = createIsolatedResourceLoader({ agentId: "matt", targetCwd: process.env.HAQI_TEST_TARGET, phase: "implement" });`,
      `console.log(JSON.stringify({ agentsFiles: loader.getAgentsFiles().agentsFiles, prompt: loader.getSystemPrompt() }));`,
    ].join("\n");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: tempHome,
        HAQI_HOME: join(tmpRoot, "haqi-home"),
        HAQI_TEST_TARGET: targetCwd,
        HAQI_TEST_LOADER: loaderUrl,
      },
    });
    const parsed = JSON.parse(out.trim().split("\n").at(-1));
    const filesText = parsed.agentsFiles.map((f) => `${f.path}\n${f.content}`).join("\n");
    assert.ok(filesText.includes("SENTINEL_TARGET_CONTEXT"), `target AGENTS.md must be loaded, got: ${filesText}`);
    assert.ok(parsed.prompt.includes("SENTINEL_TARGET_CONTEXT"), "system prompt must carry the target context");
    const combined = `${filesText}\n${parsed.prompt}`;
    assert.equal(combined.includes("SENTINEL_HOME_CONTEXT"), false, "HOME AGENTS.md must never be loaded (home walk boundary)");
    assert.equal(combined.includes("SENTINEL_PI_AGENT_CONTEXT"), false, "~/.pi/agent AGENTS.md must never be loaded");
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
