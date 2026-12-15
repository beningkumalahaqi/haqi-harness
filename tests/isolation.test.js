import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { loadAgentSkills } from "../dist/skills.js";
import { createIsolatedResourceLoader } from "../dist/runtime/resource-loader.js";

test("main loads exactly its exclusive task-routing skill (no specialist skills)", () => {
  const names = loadAgentSkills("main").map((s) => s.name);
  assert.deepEqual(names, ["task-routing"]);
  for (const specialistSkill of ["poteto-mode", "karpathy-guidelines", "code-review", "figure-it-out"]) {
    assert.equal(names.includes(specialistSkill), false);
  }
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
  // no overlap between specialist inventories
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
