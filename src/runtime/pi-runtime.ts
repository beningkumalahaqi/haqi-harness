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
// Re-stat the isolated secret files on every guard call (2 stats, cheap):
// auth/models may be created or recreated (login/rotation) after earlier
// calls, and a forever-cache would miss hardlinks to the new inodes.
function secretFileIds(): FileId[] {
  const ids: FileId[] = [];
  for (const p of [PATHS.authPath, PATHS.modelsPath]) {
    try {
      const st = statSync(p);
      ids.push({ dev: st.dev, ino: st.ino });
    } catch {
      // not created (yet); nothing to compare against this call
    }
  }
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
 * publishing/pushing/PR creation. Detected by a deterministic token scan,
 * NOT a regex over the command text: an ambiguously-quantified flag group
 * (`git -a` repeated) is a ReDoS the agent could trigger synchronously in
 * this guard, blocking even the prompt-timeout abort.
 */
const FORBIDDEN_PAIRS = new Set([
  "git push",
  "gh release",
  "npm publish",
  "pnpm publish",
  "yarn publish",
  "cargo publish",
  "docker push",
  "twine upload",
]);
const FORBIDDEN_TRIPLES = new Set(["gh pr create", "yarn npm publish"]);
/** Flag tokens that consume the following token as their value. */
const PUBLISH_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config",
  "--exec-path",
  "--super-prefix",
]);
/** Hard bound on tokens examined per segment by the publish scan. */
const MAX_PUBLISH_SCAN_TOKENS = 2000;
const DECODE_PIPE_SHELLS = new Set(["sh", "bash", "python", "python3", "node"]);

function tokenizeSegment(segment: string): string[] {
  return segment.split(/[\s&()<>\"'`]+/).filter(Boolean);
}

/** Basename of the first meaningful token, unwrapping leading sudo/env. */
function stageVerb(tokens: string[]): string | undefined {
  const meaningful = tokens.filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
  let word = meaningful[0]?.replace(/^\(+/, "");
  if (word && /^(sudo|env)$/.test(word.replace(/.*\//, "")) && meaningful.length > 1) {
    word = meaningful[1]!.replace(/^\(+/, "");
  }
  return word?.replace(/.*\//, "");
}

/**
 * Scan one segment's tokens for a never-allowed operation. Linear walk:
 * skip leading env assignments and sudo/env wrappers, drop flag tokens
 * (consuming the next token too for known value-flags like `-c`), then
 * check consecutive cleaned token pairs/triples. Returns the matched
 * operation text, or null. Bounded to MAX_PUBLISH_SCAN_TOKENS.
 */
function forbiddenPublishMatch(tokens: string[]): string | null {
  const cleaned: string[] = [];
  const limit = Math.min(tokens.length, MAX_PUBLISH_SCAN_TOKENS);
  let i = 0;
  while (i < limit) {
    const t = tokens[i]!;
    const base = t.replace(/^\(+/, "").replace(/.*\//, "");
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || base === "sudo" || base === "env") {
      i++;
      continue;
    }
    break;
  }
  for (; i < limit; i++) {
    const t = tokens[i]!;
    if (t.startsWith("-")) {
      if (PUBLISH_VALUE_FLAGS.has(t)) i++;
      continue;
    }
    cleaned.push(t.replace(/.*\//, "").toLowerCase());
  }
  for (let j = 0; j < cleaned.length; j++) {
    const triple = cleaned.slice(j, j + 3).join(" ");
    if (j + 2 < cleaned.length && FORBIDDEN_TRIPLES.has(triple)) return triple;
    const pair = cleaned.slice(j, j + 2).join(" ");
    if (j + 1 < cleaned.length && FORBIDDEN_PAIRS.has(pair)) return pair;
  }
  return null;
}

/** True when a `base64` stage pipes into a shell/interpreter stage. */
function decodePipeShellDenial(joined: string): boolean {
  const verbs = joined.split("|").map((stage) => stageVerb(tokenizeSegment(stage)));
  const base64At = verbs.indexOf("base64");
  if (base64At === -1) return false;
  return verbs.slice(base64At + 1).some((v) => v !== undefined && DECODE_PIPE_SHELLS.has(v));
}

const INTERPRETER_VERBS = new Set(["python", "python3", "perl", "ruby", "node"]);
const INTERPRETER_SECRET_SUBSTRINGS = [".env", "auth", ".pi-agent", "credential"];

/**
 * Produce the text the scan sees: a "joined" command where shell word
 * splitting tricks are undone — backslash-newline and backslash escapes
 * removed, quote characters adjacent to word/path characters deleted
 * (`cat .''env` -> `cat .env`, `".pi-""agent"` -> `.pi-agent`), `$IFS`
 * blanked, and `$VAR`/`${VAR}`/`${VAR:-def}`/`${VAR-def}` expanded for the
 * vars that commonly prefix secret paths. This is scan-only normalization;
 * the original command is what executes if it passes.
 */
function joinCommandForScan(command: string): string {
  const adjacentClass = /[A-Za-z0-9_?$*.\-/]/;
  let unquoted = "";
  const flat = command.replace(/\\\r?\n/g, "").replace(/\\(.)/g, "$1").replace(/\$\{?IFS\}?/gi, " ");
  for (let i = 0; i < flat.length; i++) {
    const ch = flat[i]!;
    if (
      (ch === "'" || ch === '"') &&
      ((i > 0 && adjacentClass.test(flat[i - 1]!)) || (i + 1 < flat.length && adjacentClass.test(flat[i + 1]!)))
    ) {
      continue;
    }
    unquoted += ch;
  }
  const scanEnv: Record<string, string> = {
    HOME: homedir(),
    PI_CODING_AGENT_DIR: PATHS.agentDir,
  };
  if (process.env.HAQI_HOME) scanEnv.HAQI_HOME = expandHome(process.env.HAQI_HOME.trim());
  const lookup = (name: string): string | undefined => scanEnv[name];
  let expanded = unquoted.replace(
    /\$\{(HOME|PI_CODING_AGENT_DIR|HAQI_HOME)((?::-|-)([^}]*))?\}/g,
    (m, name: string, _op: string | undefined, def: string | undefined) => lookup(name) ?? def ?? m,
  );
  expanded = expanded.replace(/\$(HOME|PI_CODING_AGENT_DIR|HAQI_HOME)\b/g, (m, name: string) => lookup(name) ?? m);
  return expanded;
}

/** Glob segment that can only match `.pi-agent` (e.g. a `.pi-age*` segment before a `.json` file). */
function isSecretGlobPath(clean: string): boolean {
  const segments = clean.split(/[\\/]+/).filter(Boolean);
  return segments.some((seg, idx) => {
    if (!seg.includes("*")) return false;
    const prefix = seg.slice(0, seg.indexOf("*"));
    if (prefix.length < 4 || !".pi-agent".startsWith(prefix)) return false;
    return idx < segments.length - 1 || segments[segments.length - 1]!.endsWith(".json");
  });
}

/**
 * Denylist scan for bash commands. Bash cannot be fully contained without
 * a sandbox (interpreters/redirects can reach anything the user can), so
 * this is defense-in-depth: deny never-allowed operations and any command
 * referencing a secret-looking or hardlinked-secret path token.
 *
 * Residual (accepted): arbitrary interpreters/decoders can still construct
 * secret paths dynamically (chr()/string building, `python -c` file reads,
 * `openssl … | sh`, variables built by concatenation, inline aliases, …).
 * The scan closes the direct forms — quote-concat, parameter expansion,
 * globs, dynamic command words, decode-pipe-shell, inline-code secret
 * references — but cannot close the class. Remaining layers are the env
 * scrub in guardBash's spawnHook (no credentials reach the child) and the
 * prompt rules. A real fix requires OS-level sandboxing of bash.
 */
function bashCommandDenial(command: string, cwd: string): string | null {
  const joined = joinCommandForScan(command);
  if (decodePipeShellDenial(joined)) {
    return `Access denied: bash command pipes decoded output into a shell/interpreter. Decoding into sh/bash/python/node is never allowed here.`;
  }
  // Scan per command segment so the echo/printf exemption below applies to
  // the segment that actually echoes, not a chained earlier command.
  for (const segment of joined.split(/&&|\|\||[;|]/)) {
    const tokens = tokenizeSegment(segment);
    const forbidden = forbiddenPublishMatch(tokens);
    if (forbidden) {
      return `Access denied: bash command matches a never-allowed operation ("${forbidden}"). This harness never pushes, publishes, or creates PRs/releases — stop after reporting for manual review.`;
    }
    const meaningful = tokens.filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    let commandWord = meaningful[0]?.replace(/^\(+/, "");
    if (commandWord && /^(sudo|env)$/.test(commandWord.replace(/.*\//, "")) && meaningful.length > 1) {
      commandWord = meaningful[1]!.replace(/^\(+/, "");
    }
    const verb = commandWord?.replace(/.*\//, "");
    if (commandWord?.startsWith("$")) {
      return `Access denied: bash command uses a dynamic command word ("${commandWord}"). Run the command by its literal name.`;
    }
    // Inline interpreter code referencing secret-ish strings (post-join).
    if (verb && INTERPRETER_VERBS.has(verb) && tokens.some((t) => t === "-c" || t === "-e")) {
      const lower = segment.toLowerCase();
      if (INTERPRETER_SECRET_SUBSTRINGS.some((s) => lower.includes(s))) {
        return `Access denied: bash inline interpreter code references a secret-looking path. Credential/secret files are never exposed to the agent.`;
      }
    }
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
      if (isSecretLookingPath(clean) || clean.includes(".pi-agent") || isSecretGlobPath(clean)) {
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
    // target project with the isolated agent dir. Child env is an
    // ALLOWLIST only — provider keys (*_API_KEY, HAQI_*, AWS_*, GH_TOKEN,
    // GITHUB_TOKEN, …) must never reach the shell, where `env`/`printenv`
    // or any interpreter could exfiltrate them into tool output. The SDK
    // injects PI_SESSION_*/PI_PROVIDER/etc. into spawnCtx.env BEFORE this
    // hook runs, so preserve any PI_* keys already present.
    spawnHook: (spawnCtx) => {
      const allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"]);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(spawnCtx.env)) {
        if (v !== undefined && (allowed.has(k) || k.startsWith("PI_"))) env[k] = v;
      }
      env.PI_CODING_AGENT_DIR = PATHS.agentDir;
      return { ...spawnCtx, cwd: targetCwd, env };
    },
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
        let timedOut = false;
        let promptSettled = false;
        let promptSettledPromise: Promise<void> | undefined;
        try {
          const promptPromise = session.prompt(prompt);
          // If the timeout wins, the prompt may reject later; attach a
          // catch now so the losing promise never surfaces as unhandled,
          // and track its settlement for the post-timeout grace below.
          promptPromise.catch(() => undefined);
          promptSettledPromise = promptPromise.then(
            () => {
              promptSettled = true;
            },
            () => {
              promptSettled = true;
            },
          );
          await Promise.race([
            promptPromise,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                timedOut = true;
                void (async () => {
                  // Abort, but only wait a 10s grace for it: SDK abort()
                  // awaits idle, so a hung/signal-ignoring tool would
                  // otherwise block this rejection (and the run mutex)
                  // forever. The timeout error is authoritative either way.
                  try {
                    const aborting = session.abort().catch(() => undefined);
                    let graceTimer: ReturnType<typeof setTimeout> | undefined;
                    await Promise.race([
                      aborting,
                      new Promise<void>((resolveGrace) => {
                        graceTimer = setTimeout(resolveGrace, 10_000);
                      }),
                    ]);
                    if (graceTimer !== undefined) clearTimeout(graceTimer);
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
        } catch (err) {
          if (timedOut && promptSettledPromise) {
            // The race rejected after the 10s abort grace; wait up to 5s
            // more (15s total grace) for the losing prompt to settle so
            // the run mutex is not released over a zombie still running
            // tools. session.dispose() in the outer finally runs after
            // this, either way.
            let settleTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              promptSettledPromise,
              new Promise<void>((resolveSettle) => {
                settleTimer = setTimeout(resolveSettle, 5_000);
              }),
            ]);
            if (settleTimer !== undefined) clearTimeout(settleTimer);
            if (!promptSettled) {
              throw new Error(
                `${err instanceof Error ? err.message : String(err)} The prompt did not settle within the 15s grace period; disposing the session while it may still be running.`,
              );
            }
          }
          throw err;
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
