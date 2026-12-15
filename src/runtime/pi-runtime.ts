import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import { getAgent, isThinkingLevel, parseThinkingLevel, type ThinkingLevel } from "../agents.js";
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
// - always: secret-looking paths are denied anywhere (auth.json*, .env*,
//   .envrc, *.pem/*.key/*.p12/*.pfx, id_rsa-style keys, *credential* paths,
//   and any `.pi-agent` segment). Hardlinks to the isolated auth/models
//   files (same dev+ino under an innocent name) are denied too.
// - edit/write: containment applies in every phase — writing outside the
//   target project is never legitimate here.
// - bash: inherently leaky without a sandbox, so this is a denylist scan
//   (secret-path tokens + never-allowed publish/PR commands) plus a
//   spawnHook pinning cwd/env. Defense-in-depth, not containment.
// Denials return a tool error result instead of file content. grep/find/ls
// results are additionally post-filtered so secret files inside the target
// tree cannot leak through search/listing output.
// ---------------------------------------------------------------------------

/**
 * True for paths that must never be exposed to the agent, wherever they live.
 * Case-insensitive (macOS filesystems are too). `.env` matching requires a
 * literal dot before `env`, so `environment.ts` is not caught.
 */
export function isSecretLookingPath(p: string): boolean {
  const segments = p.split(/[\\/]+/).filter(Boolean);
  for (const segment of segments) {
    const s = segment.toLowerCase();
    if (s === ".pi-agent") return true;
    if (s === ".envrc") return true;
    if (/^auth\.json(\..*)?$/.test(s)) return true;
    if (/\.env(\..*)?$/.test(s) || s.startsWith(".env.")) return true;
    if (s.includes("credential")) return true;
  }
  const base = basename(p).toLowerCase();
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  if (/(^|[._-])id_(rsa|dsa|ecdsa|ed25519)(\.|$|[^a-z0-9])/.test(base)) return true;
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

// Hardlink defense: a file inside the target can share an inode with the
// isolated auth/models file under an innocent name — path checks are blind
// to that, so compare dev+ino against the isolated secret files.
interface FileId {
  dev: number;
  ino: number;
}
let cachedSecretFileIds: FileId[] | null = null;
function secretFileIds(): FileId[] {
  if (cachedSecretFileIds && cachedSecretFileIds.length > 0) return cachedSecretFileIds;
  const ids: FileId[] = [];
  for (const p of [PATHS.authPath, PATHS.modelsPath]) {
    try {
      const st = statSync(p);
      ids.push({ dev: st.dev, ino: st.ino });
    } catch {
      // not created yet; retry next call (don't cache the empty result)
    }
  }
  if (ids.length > 0) cachedSecretFileIds = ids;
  return ids;
}

function sameFileAsSecret(p: string): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    return secretFileIds().some((id) => id.dev === st.dev && id.ino === st.ino);
  } catch {
    return false;
  }
}

/**
 * Denial for hardlinked files: same dev+ino as the isolated auth/models
 * files is always denied; when `denyMultiLink` is set (contain mode and all
 * mutations), any regular file with nlink>1 is denied — writing/reading
 * through a hardlink can silently reach a file outside the target.
 */
function hardlinkDenial(resolved: string, denyMultiLink: boolean): string | null {
  let isFile = false;
  let nlink = 0;
  try {
    const st = statSync(resolved);
    isFile = st.isFile();
    nlink = st.nlink;
  } catch {
    return null;
  }
  if (!isFile) return null;
  if (sameFileAsSecret(resolved)) {
    return `Access denied: "${resolved}" is hardlinked to an isolated credential file. Credential/secret files are never exposed to the agent.`;
  }
  if (denyMultiLink && nlink > 1) {
    return `Access denied: "${resolved}" is a hardlinked file (nlink>1); it cannot be verified to stay inside the target project.`;
  }
  return null;
}

function pathDenial(raw: string, cwd: string, contain: boolean): string | null {
  const resolved = resolveToolPath(raw, cwd);
  if (isSecretLookingPath(resolved) || isSecretLookingPath(canonicalPath(resolved))) {
    return `Access denied: "${raw}" is a secret-looking path. Credential/secret files are never exposed to the agent.`;
  }
  if (contain && !isInside(canonicalPath(resolved), canonicalPath(cwd))) {
    return `Access denied: "${raw}" resolves outside the target working directory "${cwd}". This phase is contained to the target project.`;
  }
  return hardlinkDenial(resolved, contain);
}

/**
 * Mutation (edit/write) denial: containment applies in every phase — a
 * write outside the target project is never legitimate here. Secret paths
 * and hardlink tricks are denied as for reads.
 */
function mutationDenial(raw: string, cwd: string, targetCwd: string): string | null {
  const resolved = resolveToolPath(raw, cwd);
  if (isSecretLookingPath(resolved) || isSecretLookingPath(canonicalPath(resolved))) {
    return `Access denied: "${raw}" is a secret-looking path. Credential/secret files are never exposed to the agent.`;
  }
  if (!isInside(canonicalPath(resolved), canonicalPath(targetCwd))) {
    return `Access denied: "${raw}" resolves outside the target working directory "${targetCwd}". Writes must stay inside the target project.`;
  }
  return hardlinkDenial(resolved, true);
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

/**
 * Never-allowed bash operations (enforced in code, not just prompt rules):
 * publishing/pushing/PR creation. The `git` alternative also tolerates
 * flag args between `git` and `push` (e.g. `git -C repo push`).
 */
const FORBIDDEN_BASH_COMMAND =
  /\b(?:git\s+(?:-\S+(?:\s+\S+)?\s+)*push|gh\s+pr\s+create|gh\s+release|npm\s+publish|docker\s+push)\b/;

/**
 * Denylist scan for bash commands. Bash cannot be fully contained without
 * a sandbox (interpreters/redirects can reach anything the user can), so
 * this is defense-in-depth: deny never-allowed operations and any command
 * referencing a secret-looking or hardlinked-secret path token.
 */
function bashCommandDenial(command: string, cwd: string): string | null {
  // Expand the env vars that commonly prefix secret paths so token checks
  // see real paths, and undo shell escaping / $IFS joins for the scan.
  const expandVar = (_m: string, name: string) => (name === "HOME" ? homedir() : PATHS.agentDir);
  const scan = command
    .replace(/\$\{(HOME|PI_CODING_AGENT_DIR)\}/g, expandVar)
    .replace(/\$(HOME|PI_CODING_AGENT_DIR)\b/g, expandVar);
  const deescaped = scan.replace(/\\(.)/g, "$1").replace(/\$\{?IFS\}?/gi, " ");
  const forbidden = deescaped.match(FORBIDDEN_BASH_COMMAND);
  if (forbidden) {
    return `Access denied: bash command matches a never-allowed operation ("${forbidden[0]}"). This harness never pushes, publishes, or creates PRs/releases — stop after reporting for manual review.`;
  }
  // Scan per command segment so the echo/printf exemption below applies to
  // the segment that actually echoes, not a chained earlier command.
  for (const segment of deescaped.split(/&&|\|\||[;|]/)) {
    const tokens = segment.split(/[\s&()<>\"'`]+/).filter(Boolean);
    const verb = tokens.find((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t))?.replace(/.*\//, "");
    for (const token of tokens) {
      // Normalize VAR=value and --flag=value tokens to their value part.
      const clean = token.replace(/[,]+$/, "").replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "").replace(/^--?[A-Za-z0-9_-]*=/, "");
      if (!clean || clean.startsWith("-")) continue;
      // Merely echoing the expanded $HOME/$PI_CODING_AGENT_DIR value itself
      // (no subpath) is not a secret read; subpaths/auth.json still deny.
      if (
        (verb === "echo" || verb === "printf") &&
        (clean === PATHS.agentDir || clean === homedir() || clean === join(homedir(), ".pi-agent"))
      ) {
        continue;
      }
      if (isSecretLookingPath(clean)) {
        return `Access denied: bash command references secret-looking path "${clean}". Credential/secret files are never exposed to the agent.`;
      }
      const resolved = resolveToolPath(clean, cwd);
      if (isSecretLookingPath(resolved)) {
        return `Access denied: bash command references secret-looking path "${clean}". Credential/secret files are never exposed to the agent.`;
      }
      const hard = hardlinkDenial(resolved, false);
      if (hard) {
        return `Access denied: bash command references "${clean}", which is hardlinked to an isolated credential file.`;
      }
    }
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

function grepLineDenial(line: string, cwd: string, searchRaw: string | undefined, contain: boolean): boolean {
  const match = line.match(/^(.+?)(?::\d+: |-\d+- )/);
  const filePart = match?.[1] ?? line;
  if (isSecretLookingPath(filePart)) return true;
  const searchPath = resolveToolPath(searchRaw ?? ".", cwd);
  const resolved = resolveToolPath(filePart, searchPath);
  if (isSecretLookingPath(resolved)) return true;
  // grep over "." must not leak a hardlinked secret under an innocent name.
  return hardlinkDenial(resolved, contain) !== null;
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
            .filter((line) => !grepLineDenial(line, cwd, params.path, contain))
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

function guardEdit(targetCwd: string) {
  const base = createEditToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const denial = mutationDenial(params.path, ctx?.cwd ?? targetCwd, targetCwd);
      if (denial) return deniedResult(denial);
      return base.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

function guardWrite(targetCwd: string) {
  const base = createWriteToolDefinition(targetCwd);
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const denial = mutationDenial(params.path, ctx?.cwd ?? targetCwd, targetCwd);
      if (denial) return deniedResult(denial);
      return base.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

function guardBash(targetCwd: string) {
  const base = createBashToolDefinition(targetCwd, {
    // Pin cwd/env regardless of session ctx: bash always runs in the
    // target project with the isolated agent dir.
    spawnHook: (spawnCtx) => ({
      ...spawnCtx,
      cwd: targetCwd,
      env: { ...spawnCtx.env, PI_CODING_AGENT_DIR: PATHS.agentDir },
    }),
  });
  return defineTool({
    ...base,
    execute: async (...args: Parameters<typeof base.execute>) => {
      const [toolCallId, params, signal, onUpdate, ctx] = args;
      const denial = bashCommandDenial(params.command, ctx?.cwd ?? targetCwd);
      if (denial) return deniedResult(denial);
      return base.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  });
}

/**
 * Guarded tool definitions (same names as the builtins).
 * `contain` adds target-cwd containment to read/grep/find/ls; edit/write
 * are always contained; bash is denylist-scanned (see bashCommandDenial).
 */
export function createGuardedToolDefinitions(targetCwd: string, contain: boolean) {
  return [
    guardRead(targetCwd, contain),
    guardGrep(targetCwd, contain),
    guardFind(targetCwd, contain),
    guardLs(targetCwd, contain),
    guardEdit(targetCwd),
    guardWrite(targetCwd),
    guardBash(targetCwd),
  ];
}

/**
 * Production runner: Pi SDK in-process (createAgentSession) with FULL isolation:
 * agentDir = <harness>/.pi-agent, in-memory settings, local-session-dir,
 * ModelRuntime backed by the LOCAL auth.json/models.json only, custom ResourceLoader.
 * Global ~/.pi/agent settings/skills/extensions/prompts are never read.
 * Credentials come from env vars at runtime or a local `haqi auth` login — never copied.
 */
/**
 * Serializes run() calls process-wide: PI_CODING_AGENT_DIR is process-global,
 * so overlapping runs would otherwise delete/restore each other's value
 * mid-flight (and leave it polluted afterwards).
 */
let runMutexChain: Promise<void> = Promise.resolve();

/** HAQI_PROMPT_TIMEOUT_MS: default 600000 (10 min); 0/invalid-ish disables only via explicit 0. */
function promptTimeoutMs(): number {
  const raw = process.env.HAQI_PROMPT_TIMEOUT_MS;
  if (raw === undefined) return 600_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 600_000;
  return Math.floor(n);
}

export class PiSdkRunner implements SpecialistRunner {
  constructor(private opts: PiRuntimeOptions = {}) {}

  async run(req: SpecialistRunRequest) {
    const result = runMutexChain.then(() => this.runLocked(req));
    runMutexChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async runLocked(req: SpecialistRunRequest) {
    // SDK getAgentDir()/getBinDir() fall back to ~/.pi/agent unless
    // PI_CODING_AGENT_DIR points at the isolated agent dir. Set it for the
    // whole run (session creation + tool execution) and restore afterwards.
    // Safe from interleaving because run() is mutex-serialized above.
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
      const rawModel = this.opts.model.trim();
      const idx = rawModel.indexOf("/");
      if (idx <= 0 || idx === rawModel.length - 1) {
        throw new Error(`--model must be "provider/modelId", got "${this.opts.model}"`);
      }
      const provider = rawModel.slice(0, idx).trim().toLowerCase();
      let modelId = rawModel.slice(idx + 1).trim();
      // Strip a trailing ":<thinkingLevel>" suffix for lookup only when it
      // is a valid level — preserves ids like ollama "llama3.1:8b".
      const colon = modelId.lastIndexOf(":");
      if (colon > 0) {
        const suffix = modelId.slice(colon + 1).trim().toLowerCase();
        if (isThinkingLevel(suffix)) modelId = modelId.slice(0, colon).trim();
      }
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
      const timeoutMs = promptTimeoutMs();
      if (timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            session.prompt(prompt),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                void (async () => {
                  try {
                    await session.abort();
                  } catch {
                    // best effort; the timeout error below is authoritative
                  }
                  reject(
                    new Error(
                      `Session prompt timed out after ${timeoutMs}ms (HAQI_PROMPT_TIMEOUT_MS) and was aborted. Set HAQI_PROMPT_TIMEOUT_MS=0 to disable the timeout.`,
                    ),
                  );
                })();
              }, timeoutMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else {
        await session.prompt(prompt);
      }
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
