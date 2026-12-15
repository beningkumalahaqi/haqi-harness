import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createAgentSession,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import { getAgent, parseThinkingLevel, type ThinkingLevel } from "../agents.js";
import { PATHS } from "../paths.js";
import { createIsolatedResourceLoader } from "./resource-loader.js";
import type { SpecialistRunner, SpecialistRunRequest } from "./runner-types.js";

export interface PiRuntimeOptions {
  /** "provider/modelId" or undefined = first available model in the isolated runtime. */
  model?: string;
  /** HAQI_THINKING value; validated against the allowed set, invalid values fall back to the agent default. */
  thinking?: string;
}

/**
 * Provider -> env var holding its API key (matches pi-ai's env-api-keys map:
 * google uses GEMINI_API_KEY, xai uses XAI_API_KEY).
 * "openai-codex" is deliberately absent: it authenticates via OAuth stored in
 * the isolated auth.json, never via OPENAI_API_KEY/HAQI_API_KEY.
 */
export const ENV_KEY_BY_PROVIDER: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
};

// ---------------------------------------------------------------------------
// Read-only containment + secret-path denial for the file tools.
//
// Builtin tool definitions are wrapped (same names/descriptions/parameters)
// and registered as customTools, which shadow the builtins in the session
// tool registry. The guard runs before delegating to the builtin:
// - contain=true (investigate/plan): the resolved path must stay inside the
//   target cwd (absolute paths and `..` escapes outside it are denied).
// - always: secret-looking paths are denied anywhere (auth.json, .env*,
//   *.pem/*.key/*.p12/*.pfx, id_rsa-style keys, *credential* paths).
// Denials return a tool error result instead of file content. grep/find/ls
// results are additionally post-filtered so secret files inside the target
// tree cannot leak through search/listing output.
// ---------------------------------------------------------------------------

/** True for paths that must never be exposed to the agent, wherever they live. */
export function isSecretLookingPath(p: string): boolean {
  const segments = p.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const s = segment.toLowerCase();
    if (s === "auth.json" || s === ".env" || s.startsWith(".env.") || s.includes("credential")) return true;
  }
  const base = basename(p).toLowerCase();
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(base)) return true;
  return false;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

function resolveToolPath(raw: string, cwd: string): string {
  return resolve(cwd, expandHome(raw));
}

/** Canonicalize via the nearest existing ancestor (handles symlinks + not-yet-existing files). */
function canonicalPath(p: string): string {
  const absolute = resolve(p);
  let current = absolute;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function pathDenial(raw: string, cwd: string, contain: boolean): string | null {
  const resolved = resolveToolPath(raw, cwd);
  if (isSecretLookingPath(resolved) || isSecretLookingPath(canonicalPath(resolved))) {
    return `Access denied: "${raw}" is a secret-looking path. Credential/secret files are never exposed to the agent.`;
  }
  if (contain && !isInside(canonicalPath(resolved), canonicalPath(cwd))) {
    return `Access denied: "${raw}" resolves outside the target working directory "${cwd}". This phase is contained to the target project.`;
  }
  return null;
}

function patternDenial(pattern: string | undefined, contain: boolean): string | null {
  if (!contain || !pattern) return null;
  const p = pattern.replace(/^!+/, "");
  if (isAbsolute(expandHome(p))) {
    return `Access denied: pattern "${pattern}" is an absolute path. This phase is contained to the target project.`;
  }
  if (p.split(/[\\/]+/).includes("..")) {
    return `Access denied: pattern "${pattern}" escapes the target working directory. This phase is contained to the target project.`;
  }
  return null;
}

function deniedResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], details: undefined, isError: true };
}

function mapTextContent<T extends { content: Array<{ type: string; text?: string }> }>(
  result: T,
  fn: (text: string) => string,
  emptyFallback: string,
): T {
  const content = result.content.map((block) => {
    if (block.type !== "text" || typeof block.text !== "string") return block;
    const text = fn(block.text);
    return { ...block, text: text.trim() ? text : emptyFallback };
  });
  return { ...result, content } as T;
}

function grepLineDenial(line: string, cwd: string, searchRaw: string | undefined): boolean {
  const match = line.match(/^(.+?)(?::\d+: |-\d+- )/);
  const filePart = match ? match[1] : line;
  if (isSecretLookingPath(filePart)) return true;
  const searchPath = resolveToolPath(searchRaw ?? ".", cwd);
  return isSecretLookingPath(resolveToolPath(filePart, searchPath));
}

function guardRead(targetCwd: string, contain: boolean) {
  const base = createReadToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const denial = pathDenial(params.path, ctx?.cwd ?? targetCwd, contain);
      if (denial) return deniedResult(denial);
      return base.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

function guardGrep(targetCwd: string, contain: boolean) {
  const base = createGrepToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const cwd = ctx?.cwd ?? targetCwd;
      const denial = pathDenial(params.path ?? ".", cwd, contain) ?? patternDenial(params.glob, contain);
      if (denial) return deniedResult(denial);
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      return mapTextContent(
        result,
        (text) =>
          text
            .split("\n")
            .filter((line) => !grepLineDenial(line, cwd, params.path))
            .join("\n"),
        "No matches found",
      );
    },
  });
}

function guardFind(targetCwd: string, contain: boolean) {
  const base = createFindToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const cwd = ctx?.cwd ?? targetCwd;
      const denial = pathDenial(params.path ?? ".", cwd, contain) ?? patternDenial(params.pattern, contain);
      if (denial) return deniedResult(denial);
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      return mapTextContent(
        result,
        (text) =>
          text
            .split("\n")
            .filter((line) => !line.startsWith("[") && !isSecretLookingPath(line))
            .join("\n"),
        "No files found matching pattern",
      );
    },
  });
}

function guardLs(targetCwd: string, contain: boolean) {
  const base = createLsToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const denial = pathDenial(params.path ?? ".", ctx?.cwd ?? targetCwd, contain);
      if (denial) return deniedResult(denial);
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      return mapTextContent(
        result,
        (text) =>
          text
            .split("\n")
            .filter((line) => !isSecretLookingPath(line.replace(/\/$/, "")))
            .join("\n"),
        "(empty directory)",
      );
    },
  });
}

/**
 * Guarded read/grep/find/ls definitions (same names as the builtins).
 * `contain` adds target-cwd containment on top of secret-path denial.
 */
export function createGuardedToolDefinitions(targetCwd: string, contain: boolean) {
  return [guardRead(targetCwd, contain), guardGrep(targetCwd, contain), guardFind(targetCwd, contain), guardLs(targetCwd, contain)];
}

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
    // SDK getAgentDir()/getBinDir() fall back to ~/.pi/agent unless
    // PI_CODING_AGENT_DIR points at the isolated agent dir. Set it for the
    // whole run (session creation + tool execution) and restore afterwards.
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = PATHS.agentDir;
    try {
      return await this.runIsolated(req);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  }

  private async runIsolated(req: SpecialistRunRequest) {
    const agentDef = getAgent(req.agentId);
    mkdirSync(join(PATHS.sessionsDir, req.agentId), { recursive: true });

    const modelRuntime = await ModelRuntime.create({
      authPath: PATHS.authPath,
      modelsPath: PATHS.modelsPath,
    });

    let model: Awaited<ReturnType<ModelRuntime["getAvailable"]>>[number] | undefined;
    if (this.opts.model) {
      // Split on the FIRST "/": model ids may contain slashes
      // (e.g. openrouter/meta-llama/llama-3.1-405b).
      const idx = this.opts.model.indexOf("/");
      if (idx <= 0 || idx === this.opts.model.length - 1) {
        throw new Error(`--model must be "provider/modelId", got "${this.opts.model}"`);
      }
      const provider = this.opts.model.slice(0, idx);
      const modelId = this.opts.model.slice(idx + 1);
      model = modelRuntime.getModel(provider, modelId);
      if (!model) throw new Error(`Model ${this.opts.model} not found in isolated runtime. Run \`haqi doctor\` or \`haqi auth\`.`);
      // HAQI_API_KEY is applied only here, where the provider was explicitly
      // requested (--model / HAQI_MODEL). openai-codex never gets a runtime
      // API key: it uses OAuth from the local authPath.
      if (provider !== "openai-codex") {
        const envName = ENV_KEY_BY_PROVIDER[provider];
        const key = (envName && process.env[envName]) || process.env.HAQI_API_KEY;
        if (key) await modelRuntime.setRuntimeApiKey(provider, key);
      }
    } else {
      // No explicit provider: never spray HAQI_API_KEY at an arbitrary
      // first-available provider. Only provider-specific env keys are set
      // (before availability resolution); the SDK additionally resolves
      // provider env vars itself.
      for (const [provider, envName] of Object.entries(ENV_KEY_BY_PROVIDER)) {
        const key = process.env[envName];
        if (key) await modelRuntime.setRuntimeApiKey(provider, key);
      }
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
    }

    const resourceLoader = createIsolatedResourceLoader({ agentId: req.agentId, targetCwd: req.targetCwd, phase: req.phase });
    const readOnly = req.phase !== "implement";
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: true },
      retry: { enabled: true, maxRetries: 2 },
    });
    const thinkingLevel: ThinkingLevel = parseThinkingLevel(this.opts.thinking, agentDef.defaultThinking);

    const { session } = await createAgentSession({
      cwd: req.targetCwd,
      agentDir: PATHS.agentDir,
      modelRuntime,
      model,
      thinkingLevel,
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.create(req.targetCwd, join(PATHS.sessionsDir, req.agentId)),
      tools: readOnly ? ["read", "grep", "find", "ls"] : ["read", "bash", "edit", "write", "grep", "find", "ls"],
      // Guarded tools shadow the builtins under the same names: read-only
      // phases are contained to targetCwd; secret paths are always denied.
      customTools: createGuardedToolDefinitions(req.targetCwd, readOnly),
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
