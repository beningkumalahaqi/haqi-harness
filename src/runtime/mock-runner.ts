import { loadAgentSkills } from "../skills.js";
import type { SpecialistRunner, SpecialistRunRequest } from "./runner-types.js";

/** Deterministic runner for tests and offline smoke runs. Never edits files. */
export class MockRunner implements SpecialistRunner {
  calls: SpecialistRunRequest[] = [];

  async run(req: SpecialistRunRequest) {
    this.calls.push(req);
    const skillsLoaded = loadAgentSkills(req.agentId).map((s) => s.name);
    if (req.phase === "investigate") {
      return { text: `[mock:${req.agentId}] Investigation of "${req.task}" in ${req.targetCwd}. Affected areas: (mock)`, skillsLoaded };
    }
    if (req.phase === "plan") {
      return {
        text: `[mock:${req.agentId}] PLAN\nObjective: ${req.task}\nAcceptance criteria: (mock) behavior verified by relevant tests.\nAffected: (mock)\nRisks: low (mock).`,
        skillsLoaded,
      };
    }
    return {
      text: `[mock:${req.agentId}] REPORT\nImplemented (mock): ${req.task}\nPlan followed: ${req.plan ? "yes" : "n/a"}\nChecks: see workflow verification.`,
      skillsLoaded,
    };
  }
}
