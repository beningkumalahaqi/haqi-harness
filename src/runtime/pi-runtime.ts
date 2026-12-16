import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  /**
   * Test seam: caller-provided ModelRuntime (e.g. with a faux/test provider
   * registered). When set, run() skips ModelRuntime.create AND all runtime
   * API-key injection; the caller owns auth/provider wiring for this runtime.
   */
  modelRuntime?: ModelRuntime;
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
/** Flag tokens that consume the following token as their value (union across git/gh/npm/docker/cargo/twine/pnpm/yarn). */
const PUBLISH_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "-R",
  "-H",
  "--repo",
  "--host",
  "--config",
  "--context",
  "--loglevel",
  "--log-level",
  "--registry",
  "--access",
  "--tag",
  "--otp",
  "--manifest-path",
  "--color",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
]);
const PUBLISH_COLOR_VALUES = new Set(["always", "auto", "never", "ansi", "html"]);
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
 * skip leading env assignments and sudo/env/command/exec wrappers, drop flag
 * tokens (consuming the next token too for known value-flags like `-c` or
 * `--repo`), so intervening flag+value pairs between verb and subcommand
 * (e.g. `gh --repo o/r pr create`, `npm --loglevel error publish`) do not
 * split the pair/triple. Then check consecutive cleaned token pairs/triples.
 * Returns the matched operation text, or null. Bounded to MAX_PUBLISH_SCAN_TOKENS.
 */
function forbiddenPublishMatch(tokens: string[]): string | null {
  // Over-cap commands are fail-closed denied by the caller sentinel: scanning
  // only a prefix would let `npm --loglevel=error`×2100 + `publish` slip past.
  if (tokens.length > MAX_PUBLISH_SCAN_TOKENS) return "__TOKEN_CAP__";
  const cleaned: string[] = [];
  const limit = tokens.length;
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
      // `--flag=value` carries its value; `--color` only consumes a following
      // color word (its value is otherwise optional, e.g. `git --color push`).
      if (!t.includes("=") && PUBLISH_VALUE_FLAGS.has(t)) {
        if (t === "--color") {
          const next = tokens[i + 1]?.toLowerCase();
          if (next !== undefined && PUBLISH_COLOR_VALUES.has(next)) i++;
        } else {
          i++;
        }
      }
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

/** Remove heredoc bodies (`<<EOF … EOF` lines) so data text is not scanned as commands. */
function stripHeredocBodies(command: string): string {
  const lines = command.split("\n");
  const out: string[] = [];
  let delimiter: string | null = null;
  for (const line of lines) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    out.push(line);
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (m) delimiter = m[1]!;
  }
  return out.join("\n");
}

const DYNAMIC_EXPANSION_MESSAGE =
  "Access denied: dynamic shell expansion not allowed in guarded bash. Command substitution, backticks, indirect and param-transform expansions are never allowed here.";
/** Fail-closed on constructs the scanner cannot faithfully simulate. */
function dynamicExpansionDenial(text: string): string | null {
  if (/(?<!\\)\$\(/.test(text)) return DYNAMIC_EXPANSION_MESSAGE;
  if (/(?<!\\)`/.test(text)) return DYNAMIC_EXPANSION_MESSAGE;
  if (/\$\{!/.test(text)) return DYNAMIC_EXPANSION_MESSAGE;
  if (/\$\{#/.test(text)) return DYNAMIC_EXPANSION_MESSAGE;
  if (/\$\{[A-Za-z_][A-Za-z0-9_]*[@#%/]/.test(text)) return DYNAMIC_EXPANSION_MESSAGE;
  return null;
}

/** Flatten escapes/`$IFS` so word-splitting tricks are undone for the scan. */
function flattenEscapes(command: string): string {
  return command.replace(/\\\r?\n/g, "").replace(/\\(.)/g, "$1").replace(/\$\{?IFS\}?/gi, " ");
}

/** Delete quote chars adjacent to word/path chars (`cat .''env` -> `cat .env`, `".pi-""agent"` -> `.pi-agent`). */
function quoteJoinText(text: string): string {
  const adjacentClass = /[A-Za-z0-9_?$*.\-/]/;
  let unquoted = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (
      (ch === "'" || ch === '"') &&
      ((i > 0 && adjacentClass.test(text[i - 1]!)) || (i + 1 < text.length && adjacentClass.test(text[i + 1]!)))
    ) {
      continue;
    }
    unquoted += ch;
  }
  return unquoted;
}

/** Remove double/single-quoted spans (payload removal for publish-scan FP reduction). */
function stripQuotedSpans(text: string): string {
  return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

/**
 * Simulated child env for expansion: the scrubbed allowlist values the bash
 * child will actually have (from this process's env), plus a SCAN-ONLY seed
 * `PI_CODING_AGENT_DIR=PATHS.agentDir` so explicit references to it expand
 * fail-closed to the agent dir even though it is never handed to the child.
 * `HAQI_HOME` is deliberately absent (scrubbed from the child).
 */
function initialSimEnv(cwd: string): Map<string, string> {
  const env = new Map<string, string>();
  for (const k of ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"]) {
    const v = process.env[k];
    if (v !== undefined) env.set(k, v);
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k.startsWith("PI_") && k !== "PI_CODING_AGENT_DIR") env.set(k, v);
  }
  if (!env.has("HOME")) env.set("HOME", homedir());
  env.set("PWD", cwd);
  env.delete("HAQI_HOME");
  env.set("PI_CODING_AGENT_DIR", PATHS.agentDir); // scan-only seed, never spawned (see guardBash)
  return env;
}

/**
 * Expand `$VAR`/`${VAR}`/`${VAR:-def}`/`${VAR-def}`/`${VAR:+alt}`/`${VAR+alt}`
 * against the simulated env with real bash semantics (`:-`/` :+` treat empty
 * as unset; `-`/`+` only test unset). Unset vars expand to empty, as in the
 * child. `def`/`alt` are expanded recursively (bounded depth).
 */
function expandVars(text: string, env: Map<string, string>, depth = 0): string {
  if (depth > 10) return text;
  const expanded = text.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:-|-|:\+|\+)([^}]*))?\}/g,
    (_m, name: string, op: string | undefined, def: string | undefined) => {
      const val = env.get(name);
      if (op === ":-") return val !== undefined && val !== "" ? val : expandVars(def ?? "", env, depth + 1);
      if (op === "-") return val !== undefined ? val : expandVars(def ?? "", env, depth + 1);
      if (op === ":+") return val !== undefined && val !== "" ? expandVars(def ?? "", env, depth + 1) : "";
      if (op === "+") return val !== undefined ? expandVars(def ?? "", env, depth + 1) : "";
      return val ?? "";
    },
  );
  return expanded.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => env.get(name) ?? "");
}

/**
 * Apply leading `VAR=value` assignments (and export/declare/local/readonly/
 * typeset VAR=value) of a segment to the simulated env for later segments.
 * Values are expanded against the env AS UPDATED SO FAR (left-to-right), so
 * `A=$HOME/.pi-agent B=$A/models.json` simulates B inside the agent dir.
 */
function applySegmentAssignments(segment: string, env: Map<string, string>): void {
  const toks = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  if (toks[0] !== undefined && /^(export|declare|local|readonly|typeset)$/.test(toks[0])) i = 1;
  for (; i < toks.length; i++) {
    const m = toks[i]!.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m) break;
    env.set(m[1]!, expandVars(m[2]!, env));
  }
}

function isEnvExamplePath(p: string): boolean {
  const segments = p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  return segments.length === 1 && segments[0] === ".env.example";
}

/** One-level brace expansion (`ld/{auth,models}.json` -> variants), bounded. */
function expandBraces(token: string): string[] {
  const start = token.indexOf("{");
  if (start === -1) return [token];
  const end = token.indexOf("}", start);
  if (end === -1) return [token];
  const inside = token.slice(start + 1, end);
  if (!inside.includes(",")) return [token];
  const out: string[] = [];
  for (const part of inside.split(",")) {
    out.push(...expandBraces(token.slice(0, start) + part + token.slice(end + 1)));
    if (out.length >= 64) break;
  }
  return out.slice(0, 64);
}

type GlobTok =
  | { t: "star" }
  | { t: "any" }
  | { t: "char"; c: string }
  | { t: "class"; test: (ch: string) => boolean };

/** Parse a glob segment into tokens. Invalid classes ([z-a], unterminated) degrade to a literal '[' — never throws. */
function parseGlobSegment(seg: string): GlobTok[] {
  const toks: GlobTok[] = [];
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (c === "*") toks.push({ t: "star" });
    else if (c === "?") toks.push({ t: "any" });
    else if (c === "[") {
      const close = seg.indexOf("]", i + 1);
      if (close === -1 || close === i + 1) {
        toks.push({ t: "char", c: "[" });
        continue;
      }
      let j = i + 1;
      let neg = false;
      if (seg[j] === "!") {
        neg = true;
        j++;
      }
      const ranges: Array<[string, string]> = [];
      const singles = new Set<string>();
      let valid = true;
      let started = false;
      while (j < close) {
        started = true;
        const lo = seg[j]!;
        if (seg[j + 1] === "-" && j + 2 < close) {
          const hi = seg[j + 2]!;
          if (lo > hi) {
            valid = false;
            break;
          }
          ranges.push([lo, hi]);
          j += 3;
        } else {
          singles.add(lo);
          j++;
        }
      }
      if (!valid || !started) {
        toks.push({ t: "char", c: "[" });
        continue;
      }
      toks.push({
        t: "class",
        test: (ch: string) => {
          let m = singles.has(ch) || ranges.some(([lo, hi]) => ch >= lo && ch <= hi);
          return neg ? !m : m;
        },
      });
      i = close;
    } else {
      toks.push({ t: "char", c });
    }
  }
  return toks;
}

/**
 * Wildcard match by iterative star-backtracking (the classic two-pointer
 * algorithm) instead of a generated RegExp: many-star patterns such as
 * `*****...b` against long names are linear here, whereas the RegExp form
 * backtracks catastrophically (agent-controlled DoS inside the guard).
 */
function globSegmentMatches(seg: string, name: string): boolean {
  // Bash pathname rule: a leading dot must be matched explicitly.
  if (name.startsWith(".") && !seg.startsWith(".")) return false;
  const toks = parseGlobSegment(seg);
  const s = Array.from(name);
  let ti = 0;
  let si = 0;
  let starTok = -1;
  let starMatch = 0;
  const tokMatches = (tok: GlobTok, ch: string): boolean =>
    tok.t === "any" ? true : tok.t === "char" ? tok.c === ch : tok.t === "class" ? tok.test(ch) : false;
  while (si < s.length) {
    const tok = toks[ti];
    if (tok && tok.t !== "star" && tokMatches(tok, s[si]!)) {
      ti++;
      si++;
    } else if (tok && tok.t === "star") {
      starTok = ti;
      starMatch = si;
      ti++;
    } else if (starTok !== -1) {
      ti = starTok + 1;
      starMatch++;
      si = starMatch;
    } else {
      return false;
    }
  }
  while (ti < toks.length && toks[ti]!.t === "star") ti++;
  return ti === toks.length;
}

/**
 * Expand an absolute glob pattern against the filesystem, segment-wise.
 * Bounded: max 4 glob levels, max 5000 entries examined. Returned paths are
 * lexical joins (symlink components intact) for canonical checking by caller.
 * Returns null when expansion was truncated (depth/entry caps hit): partial
 * results must NEVER be treated as exhaustive by the caller (fail-closed).
 */
function expandGlobMatches(patternAbs: string): string[] | null {
  const segments = patternAbs.split(sep).filter((s) => s !== "");
  let currents: string[] = [sep];
  let examined = 0;
  let globDepth = 0;
  for (const seg of segments) {
    const isGlob = /[*?[]/.test(seg);
    if (isGlob) {
      globDepth++;
      if (globDepth > 4) return null;
    }
    const next: string[] = [];
    for (const cur of currents) {
      if (!isGlob) {
        next.push(join(cur, seg));
        continue;
      }
      let entries: string[];
      try {
        entries = readdirSync(cur);
      } catch {
        continue;
      }
      for (const entry of entries) {
        examined++;
        if (examined > 5000) return null;
        if (globSegmentMatches(seg, entry)) next.push(join(cur, entry));
      }
    }
    currents = next;
    if (currents.length === 0) break;
  }
  return currents;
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
 * The scan closes the direct forms — quote-concat, simulated-env parameter
 * expansion, filesystem glob/brace expansion with canonical (symlink-aware)
 * path checks, dynamic command words, decode-pipe-shell, inline-code secret
 * references — but cannot close the class. Remaining layers are the env
 * scrub in guardBash's spawnHook (no credentials reach the child) and the
 * prompt rules. A real fix requires OS-level sandboxing of bash.
 */
function bashCommandDenial(command: string, cwd: string): string | null {
  // Heredoc bodies are data, not commands: strip before all scans.
  const noHeredoc = stripHeredocBodies(command);
  const dynamic = dynamicExpansionDenial(noHeredoc);
  if (dynamic) return dynamic;
  const flat = flattenEscapes(noHeredoc);
  if (decodePipeShellDenial(quoteJoinText(flat))) {
    return `Access denied: bash command pipes decoded output into a shell/interpreter. Decoding into sh/bash/python/node is never allowed here.`;
  }
  const agentCanon = canonicalPath(PATHS.agentDir);
  const simEnv = initialSimEnv(cwd);
  const secretToken = (shown: string): string =>
    `Access denied: bash command references secret-looking path "${shown}". Credential/secret files are never exposed to the agent.`;
  // Scan per command segment so the echo/printf exemption below applies to
  // the segment that actually echoes, not a chained earlier command.
  // Segments split on ; && || | and newlines; simulated env evolves across
  // segments via leading assignments / `export` (see applySegmentAssignments).
  for (const rawSegment of flat.split(/&&|\|\||[;|\n]/)) {
    const envBefore = new Map(simEnv);
    const segment = expandVars(quoteJoinText(rawSegment), simEnv);
    const tokens = tokenizeSegment(segment);
    const meaningful = tokens.filter((t) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
    let commandWord = meaningful[0]?.replace(/^\(+/, "");
    if (commandWord && /^(sudo|env)$/.test(commandWord.replace(/.*\//, "")) && meaningful.length > 1) {
      commandWord = meaningful[1]!.replace(/^\(+/, "");
    }
    const verb = commandWord?.replace(/.*\//, "");
    if (commandWord?.startsWith("$")) {
      return `Access denied: bash command uses a dynamic command word ("${commandWord}"). Run the command by its literal name.`;
    }
    // `ps` with environment flags leaks the parent process env (scrub bypass).
    if (verb === "ps") {
      const idx = tokens.findIndex((t) => t.replace(/.*\//, "") === "ps");
      const envFlagged = tokens.slice(idx + 1).some((t) => /^-?\w*e\w*$/i.test(t) || t === "eww");
      if (envFlagged) {
        return `Access denied: bash command uses ps with environment flags, which exposes the parent process environment.`;
      }
    }
    // Publish scan: for echo/printf and `commit -m` segments, quoted payloads
    // are data, not operations — strip quoted spans before the publish scan
    // (secret scan below still sees the full joined segment).
    const isCommitMessage = tokens.includes("commit") && tokens.some((t) => t === "-m" || t.startsWith("-m"));
    const publishSegment =
      verb === "echo" || verb === "printf" || isCommitMessage
        ? expandVars(quoteJoinText(stripQuotedSpans(rawSegment)), envBefore)
        : segment;
    const forbidden = forbiddenPublishMatch(tokenizeSegment(publishSegment));
    if (forbidden === "__TOKEN_CAP__") {
      return "Access denied: bash command exceeds the publish-scan token bound and cannot be verified.";
    }
    if (forbidden) {
      return `Access denied: bash command matches a never-allowed operation ("${forbidden}"). This harness never pushes, publishes, or creates PRs/releases — stop after reporting for manual review.`;
    }
    // Inline interpreter code referencing secret-ish strings (post-join).
    // Generic `process.env`/`os.environ` references are stripped first so
    // diagnostics like console.log(process.env.HOME) pass; real secret path
    // fragments (/.pi-agent, auth) still deny.
    if (verb && INTERPRETER_VERBS.has(verb) && tokens.some((t) => t === "-c" || t === "-e")) {
      const lower = segment
        .toLowerCase()
        .replaceAll("process.env", "")
        .replaceAll("os.environ", "");
      if (INTERPRETER_SECRET_SUBSTRINGS.some((s) => lower.includes(s))) {
        return `Access denied: bash inline interpreter code references a secret-looking path. Credential/secret files are never exposed to the agent.`;
      }
    }
    for (const token of tokens) {
      // Normalize VAR=value and --flag=value tokens to their value part.
      // Generic interpreter env access (`process.env.X`, `os.environ[...]`) is
      // not itself a secret path — strip it so its `.env` substring cannot
      // trip the path checks (real secret fragments after it still deny).
      const clean = token
        .replace(/[,]+$/, "")
        .replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "")
        .replace(/^--?[A-Za-z0-9_-]*=/, "")
        .replaceAll("process.env", "")
        .replaceAll("os.environ", "");
      if (!clean || clean.startsWith("-")) continue;
      if (isEnvExamplePath(clean)) continue;
      // Merely echoing the expanded $HOME/$PI_CODING_AGENT_DIR value itself
      // (no subpath) is not a secret read; subpaths/auth.json still deny.
      if (
        (verb === "echo" || verb === "printf") &&
        (clean === PATHS.agentDir || clean === homedir() || clean === join(homedir(), ".pi-agent"))
      ) {
        continue;
      }
      // /proc paths (self/parent environ etc.) are never legitimate here.
      if (clean.includes("/") && clean.split(/[\\/]+/).includes("proc")) {
        return `Access denied: bash command references a /proc path ("${clean}"), which can expose process environments.`;
      }
      for (const variant of expandBraces(clean)) {
        if (isEnvExamplePath(variant)) continue;
        if (isSecretLookingPath(variant) || variant.includes(".pi-agent") || isSecretGlobPath(variant)) {
          return secretToken(variant);
        }
        const resolved = resolveToolPath(variant, cwd);
        if (isSecretLookingPath(resolved)) return secretToken(variant);
        // Canonical check: resolves symlinks in the nearest existing ancestor,
        // catching symlink chains into the agent dir and ../ escapes.
        const canon = canonicalPath(resolved);
        if (isInside(canon, agentCanon)) return secretToken(variant);
        if (isSecretLookingPath(canon)) return secretToken(variant);
        const hard = hardlinkDenial(resolved, false);
        if (hard) {
          return `Access denied: bash command references "${variant}", which is hardlinked to an isolated credential file.`;
        }
        // Filesystem glob expansion: every matched path gets the same checks.
        if (/[*?[]/.test(variant)) {
          const globMatches = expandGlobMatches(resolved);
          if (globMatches === null) {
            return `Access denied: bash command references "${variant}", whose glob expansion exceeds scan bounds (depth/entry caps) and cannot be verified.`;
          }
          for (const match of globMatches) {
            const mCanon = canonicalPath(match);
            if (isInside(mCanon, agentCanon)) return secretToken(variant);
            if (basename(mCanon).toLowerCase() === ".env.example") continue;
            if (isSecretLookingPath(mCanon)) return secretToken(variant);
            const mHard = hardlinkDenial(match, false);
            if (mHard) {
              return `Access denied: bash command references "${variant}", which is hardlinked to an isolated credential file.`;
            }
          }
        }
      }
    }
    // Leading assignments / export in this segment affect later segments.
    applySegmentAssignments(segment, simEnv);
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

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Darwin seatbelt wrap for bash: on by default, HAQI_SANDBOX=0 disables. */
function sandboxEnabled(): boolean {
  return process.platform === "darwin" && process.env.HAQI_SANDBOX !== "0" && existsSync(SANDBOX_EXEC);
}

function sbplString(p: string): string {
  return (
    '"' +
    p
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

/**
 * Seatbelt profile for guarded bash: reads allowed except the isolated agent
 * dir, ~/.pi-agent, and any *.env file (anchored, so .env.example stays
 * readable); writes denied everywhere except the target cwd, /dev/null, and
 * tmp dirs. Paths are canonicalized first (macOS /var -> /private/var symlink
 * would otherwise miss subpath matches). Path-based only: a hardlink to a
 * secret under an innocent name still reads, hence the inode guard above.
 */
function sandboxProfileContent(targetCwd: string): string {
  const target = canonicalPath(resolve(targetCwd));
  const agentDir = canonicalPath(PATHS.agentDir);
  const homePiAgent = canonicalPath(join(homedir(), ".pi-agent"));
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    // Note: no $TMPDIR allowance. macOS TMPDIR (/var/folders/.../T) is the
    // parent of typical temp targets, so allowing it would re-open writes to
    // everything beside the target. /private/tmp only, per spec profile.
    `  (allow file-write* (subpath ${sbplString(target)}) (literal "/dev/null") (subpath "/private/tmp"))`,
    // Verified empirically (agentDir nested inside target): for matching paths
    // the LAST seatbelt rule wins, so this deny after the target allow still
    // blocks writes into the agent dir.
    `  (deny file-write* (subpath ${sbplString(agentDir)}))`,
    `  (deny file-read* (subpath ${sbplString(agentDir)}) (subpath ${sbplString(homePiAgent)}) (regex #"/\\.env$"))`,
    "",
  ].join("\n");
}

function writeSandboxProfileFile(profilePath: string, targetCwd: string): string {
  mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
  writeFileSync(profilePath, sandboxProfileContent(targetCwd), { mode: 0o600 });
  return profilePath;
}

let autoSandboxSeq = 0;
function autoSandboxProfilePath(): string {
  autoSandboxSeq += 1;
  return join(PATHS.agentDir, `sandbox-${process.pid}-${autoSandboxSeq}.sbpl`);
}

function shellQuoteSingle(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function guardBash(targetCwd: string, sandboxProfilePath?: string) {
  // Per-run profile (from runIsolated) wins; direct tool use generates its own.
  // Generation failure falls back to unsandboxed (scanner + env scrub still
  // apply): an invalid profile would fail every bash call, so never fatal here.
  let profilePath = sandboxProfilePath;
  if (profilePath === undefined && sandboxEnabled()) {
    try {
      profilePath = writeSandboxProfileFile(autoSandboxProfilePath(), targetCwd);
    } catch {
      profilePath = undefined;
    }
  }
  const base = createBashToolDefinition(targetCwd, {
    // Pin cwd/env regardless of session ctx: bash always runs in the
    // target project. Child env is an ALLOWLIST only — provider keys
    // (*_API_KEY, HAQI_*, AWS_*, GH_TOKEN, GITHUB_TOKEN, …) must never
    // reach the shell, where `env`/`printenv` or any interpreter could
    // exfiltrate them into tool output. The SDK injects
    // PI_SESSION_*/PI_PROVIDER/etc. into spawnCtx.env BEFORE this hook
    // runs, so preserve any PI_* keys already present — EXCEPT
    // PI_CODING_AGENT_DIR, which is a direct pointer at the isolated
    // credential store and must never reach the child (the scanner seeds
    // it scan-only for fail-closed expansion; see initialSimEnv).
    spawnHook: (spawnCtx) => {
      const allowed = new Set(["PATH", "HOME", "USER", "LANG", "LC_ALL", "TERM", "SHELL", "TMPDIR"]);
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(spawnCtx.env)) {
        if (v !== undefined && k !== "PI_CODING_AGENT_DIR" && (allowed.has(k) || k.startsWith("PI_"))) env[k] = v;
      }
      delete env.PI_CODING_AGENT_DIR;
      // The SDK spawns `<shell> -c <command>` (argv transport), so spawnHook
      // receives the raw agent command string. Wrap it whole as the -c payload
      // of an inner bash under sandbox-exec: the outer shell parses one
      // command, and seatbelt confines the inner shell and all its children.
      const command = profilePath
        ? `${SANDBOX_EXEC} -f ${shellQuoteSingle(profilePath)} /bin/bash -c ${shellQuoteSingle(spawnCtx.command)}`
        : spawnCtx.command;
      return { ...spawnCtx, command, cwd: targetCwd, env };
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
 * are always contained; bash is denylist-scanned (see bashCommandDenial) and,
 * on darwin, additionally wrapped in sandbox-exec when a profile path is
 * supplied (runIsolated) or generated automatically (direct tool use).
 */
export function createGuardedToolDefinitions(targetCwd: string, contain: boolean, sandboxProfilePath?: string) {
  return [
    guardRead(targetCwd, contain),
    guardGrep(targetCwd, contain),
    guardFind(targetCwd, contain),
    guardLs(targetCwd, contain),
    guardEdit(targetCwd),
    guardWrite(targetCwd),
    guardBash(targetCwd, sandboxProfilePath),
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
    // Darwin: per-run seatbelt profile for guarded bash, written into the
    // isolated agent dir (0600) and removed when the run ends. Generation
    // failure falls back to unsandboxed bash (scanner + env scrub still apply).
    let sandboxProfilePath: string | undefined;
    if (sandboxEnabled()) {
      try {
        const wf = String(req.workflowId ?? "").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || String(process.pid);
        sandboxProfilePath = writeSandboxProfileFile(join(PATHS.agentDir, `sandbox-${wf}.sbpl`), req.targetCwd);
      } catch {
        sandboxProfilePath = undefined;
      }
    }
    try {
      return await this.runIsolatedInner(req, sandboxProfilePath);
    } finally {
      if (sandboxProfilePath !== undefined) {
        try {
          rmSync(sandboxProfilePath, { force: true });
        } catch {
          // best effort; a stale profile in agentDir is inert
        }
      }
    }
  }

  private async runIsolatedInner(req: SpecialistRunRequest, sandboxProfilePath?: string) {
    const agentDef = getAgent(req.agentId);
    mkdirSync(join(PATHS.sessionsDir, req.agentId), { recursive: true });

    const injectedRuntime = this.opts.modelRuntime;
    const modelRuntime =
      injectedRuntime ??
      (await ModelRuntime.create({
        authPath: PATHS.authPath,
        modelsPath: PATHS.modelsPath,
      }));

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
      if (injectedRuntime === undefined && provider !== "openai-codex") {
        const envName = ENV_KEY_BY_PROVIDER[provider];
        const key = (envName && process.env[envName]) || process.env.HAQI_API_KEY;
        if (key) await modelRuntime.setRuntimeApiKey(provider, key);
      }
    } else {
      // No explicit provider: never spray HAQI_API_KEY at an arbitrary
      // first-available provider. Only provider-specific env keys are set
      // (before availability resolution); the SDK additionally resolves
      // provider env vars itself.
      if (injectedRuntime === undefined) {
        for (const [provider, envName] of Object.entries(ENV_KEY_BY_PROVIDER)) {
          const key = process.env[envName];
          if (key) await modelRuntime.setRuntimeApiKey(provider, key);
        }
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
      customTools: createGuardedToolDefinitions(req.targetCwd, readOnly, sandboxProfilePath),
    });

    const prompt = buildPrompt(req);
    try {
      const timeoutMs = promptTimeoutMs();
      if (timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        let promptSettled = false;
        let promptSettledPromise: Promise<void> | undefined;
        const timeoutMessage = `Session prompt timed out after ${timeoutMs}ms (HAQI_PROMPT_TIMEOUT_MS) and was aborted. Set HAQI_PROMPT_TIMEOUT_MS=0 to disable the timeout.`;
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
                  reject(new Error(timeoutMessage));
                })();
              }, timeoutMs);
            }),
          ]);
          // Abort can settle the prompt (aborted assistant message, resolved)
          // BEFORE the timeout IIFE above gets to reject(): Promise.race then
          // adopts the prompt's resolution and the timeout would be silently
          // dropped, returning "" as a successful run. timedOut wins here; the
          // catch below still applies the settlement grace when needed.
          if (timedOut) {
            throw new Error(timeoutMessage);
          }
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
