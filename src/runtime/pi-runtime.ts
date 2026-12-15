import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { getAgent } from "../agents.js";
import { PATHS } from "../paths.js";
import { createIsolatedResourceLoader } from "./resource-loader.js";
import type { SpecialistRunner, SpecialistRunRequest } from "./runner-types.js";

export interface PiRuntimeOptions {
  /** "provider/modelId" or undefined = first available model in the isolated runtime. */
  model?: string;
  thinking?: string;
}

const ENV_KEY_BY_PROVIDER: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  "openai-codex": "OPENAI_API_KEY",
  google: "GOOGLE_API_KEY",
  gemini: "GOOGLE_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
};

/**
 * Production runner: Pi SDK in-process (createAgentSession) with FULL isolation:
 * agentDir = <harness>/.pi-agent, in-memory settings, local-session-dir,
 * ModelRuntime backed by the LOCAL auth.json/models.json only, custom ResourceLoader.
 * Global ~/.pi/agent settings/skills/extensions/prompts are never read.
 * Credentials come from env vars at runtime or a local `haqi auth` login — never copied.
 */
export class PiSdkRunner implements SpecialistRunner {
  constructor(private opts: PiRuntimeOptions = {}) {}

  async run(req: SpecialistRunRequest) {
    const agentDef = getAgent(req.agentId);
    mkdirSync(join(PATHS.sessionsDir, req.agentId), { recursive: true });

    const modelRuntime = await ModelRuntime.create({
      authPath: PATHS.authPath,
      modelsPath: PATHS.modelsPath,
    });

    let model: Awaited<ReturnType<ModelRuntime["getAvailable"]>>[number] | undefined;
    if (this.opts.model) {
      const idx = this.opts.model.lastIndexOf("/");
      if (idx <= 0) throw new Error(`--model must be "provider/modelId", got "${this.opts.model}"`);
      const provider = this.opts.model.slice(0, idx);
      const modelId = this.opts.model.slice(idx + 1);
      model = modelRuntime.getModel(provider, modelId);
      if (!model) throw new Error(`Model ${this.opts.model} not found in isolated runtime. Run \`haqi doctor\` or \`haqi auth\`.`);
      const envName = ENV_KEY_BY_PROVIDER[provider];
      const key = (envName && process.env[envName]) || process.env.HAQI_API_KEY;
      if (key) await modelRuntime.setRuntimeApiKey(provider, key);
    } else {
      const available = await modelRuntime.getAvailable();
      model = available[0];
      if (!model) {
        throw new Error(
          "No available model in the isolated Haqi runtime. Remedies (no global config is modified):\n" +
            "  1) haqi auth login            # interactive login into <harness>/.pi-agent/auth.json\n" +
            "  2) ANTHROPIC_API_KEY=... haqi run \"...\"   # provider key via env\n" +
            "  3) haqi run --model provider/id \"...\"",
        );
      }
      const envName = ENV_KEY_BY_PROVIDER[model.provider];
      const key = (envName && process.env[envName]) || process.env.HAQI_API_KEY;
      if (key) await modelRuntime.setRuntimeApiKey(model.provider, key);
    }

    const resourceLoader = createIsolatedResourceLoader({ agentId: req.agentId, targetCwd: req.targetCwd, phase: req.phase });
    const readOnly = req.phase !== "implement";
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 },
    });

    const { session } = await createAgentSession({
      cwd: req.targetCwd,
      agentDir: PATHS.agentDir,
      modelRuntime,
      model,
      thinkingLevel: (this.opts.thinking ?? agentDef.defaultThinking) as never,
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.create(req.targetCwd, join(PATHS.sessionsDir, req.agentId)),
      tools: readOnly ? ["read", "grep", "find", "ls"] : ["read", "bash", "edit", "write", "grep", "find", "ls"],
    });

    const prompt = buildPrompt(req);
    try {
      await session.prompt(prompt);
      const text = session.getLastAssistantText() ?? "";
      return { text, skillsLoaded: resourceLoader.skills.map((s) => s.name) };
    } finally {
      session.dispose();
    }
  }
}

function buildPrompt(req: SpecialistRunRequest): string {
  const parts = [req.task];
  if (req.investigation) parts.push(`\n## Investigation findings\n${req.investigation}`);
  if (req.plan) parts.push(`\n## Approved plan\n${req.plan}`);
  if (req.phase === "implement") {
    parts.push(
      "\n## Harness rules\n- Follow the plan; smallest correct change.\n- TDD for behavior changes where sensible.\n- Run relevant checks; report exactly what ran.\n- Do not create a PR/push/merge/deploy. Stop after reporting for manual review.",
    );
  }
  return parts.join("\n");
}
