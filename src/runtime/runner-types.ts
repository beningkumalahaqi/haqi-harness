export type Phase = "investigate" | "plan" | "implement";

export interface SpecialistRunRequest {
  agentId: "pstack" | "matt" | "karpathy";
  phase: Phase;
  task: string;
  targetCwd: string;
  workflowId: string;
  plan?: string;
  investigation?: string;
}

export interface SpecialistRunResult {
  text: string;
  /** Skill names actually loaded for this run (isolation evidence). */
  skillsLoaded: string[];
}

/** Injected into the workflow controller; SDK runner in prod, mock in tests. */
export interface SpecialistRunner {
  run(req: SpecialistRunRequest): Promise<SpecialistRunResult>;
}
