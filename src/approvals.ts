import { getAgent, type SpecialistId } from "./agents.js";
import type { WorkflowConfig } from "./workflow-state.js";

export interface RunOptions {
  agent?: SpecialistId;
  targetCwd: string;
  requirePlanApproval?: boolean;
  browserEnabled?: boolean;
  allowE2e?: boolean;
  mode?: "implement" | "plan";
}

export function defaultRunConfig(agent: SpecialistId, opts: RunOptions): WorkflowConfig {
  const def = getAgent(agent);
  return {
    requirePlanApproval: opts.requirePlanApproval ?? def.defaultRequirePlanApproval,
    planApproved: false,
    browserVerificationEnabled: opts.browserEnabled ?? true,
    browserVerificationWarranted: false,
    tddExpected: def.tddExpected,
    allowE2e: opts.allowE2e ?? false,
    prAuthorized: false,
    mode: opts.mode ?? "implement",
  };
}
