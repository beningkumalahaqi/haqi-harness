import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PATHS } from "./paths.js";

export interface LogEvent {
  ts: string;
  workflowId?: string;
  agent?: string;
  event: string;
  [key: string]: unknown;
}

/**
 * Secrets are redacted from a deep copy of the event BEFORE serialization, so
 * redaction can never corrupt the JSON line being written:
 * 1. Keys matching a sensitive token (exact normalized form — letters/digits
 *    only, so Cf chars and separators are stripped — a compound suffix, or a
 *    camelCase/delimiter segment) have their whole value replaced. Count-like
 *    aggregates ("tokenizerCount", "sessionCount") are preserved.
 * 2. Keys that themselves look like secrets are replaced with "[redacted-key]".
 * 3. String values have known secret shapes (SECRET_PATTERNS) and generic
 *    `password=…` / URL-query assignments replaced.
 * 4. Buffer/typed-array/ArrayBuffer values are decoded and redacted as text,
 *    BigInt values become strings, and Error objects emit redacted
 *    {name, message, stack, cause} instead of {}.
 * 5. Budgets bound the walk (maxDepth, maxNodes charged per visit incl.
 *    shared-reference revisits, maxStringChars per string, 64KB binary cap);
 *    exhaustion substitutes "[truncated]" (and sets a top-level
 *    "_truncated": true) and never throws, so a shared DAG or hostile
 *    nesting cannot materialize an unbounded tree. String pattern scanning
 *    is bounded to the first 64KB per value before the 10k output cap.
 * Limitation: redaction is per-value — a secret split across multiple fields
 * is never reassembled, so fragments may remain partially visible. Callers
 * must not split secrets across fields.
 * The optional sink still receives the original (unredacted) event.
 */
const SENSITIVE_TOKENS = [
  "password", "passwd", "passphrase", "pwd", "secret", "token", "credential", "credentials",
  "privatekey", "apikey", "accesstoken", "refreshtoken", "authorization", "auth", "cookie", "session",
] as const;
const SENSITIVE_EXACT = new Set<string>(SENSITIVE_TOKENS);
// pwd/passwd are exact-only (pwdAttempts is metadata, not a credential); bare
// "auth" is exact/compound-only so "author"/"authCount" are not redacted.
const SENSITIVE_SEGMENTS = new Set<string>(SENSITIVE_TOKENS.filter((t) => t !== "pwd" && t !== "passwd" && t !== "auth"));
const SENSITIVE_SUFFIXES = [
  "password", "passphrase", "secret", "token", "credential", "credentials", "privatekey", "apikey", "cookie", "session",
] as const;
// Multi-segment compounds: api+key, private+key, access+token, auth+key, ...
const SENSITIVE_COMPOUNDS = new Set(["apikey", "privatekey", "accesstoken", "refreshtoken", "authkey"]);
// "…Count"/"…Attempts" aggregates are metadata (sessionCount, tokenCount), not credentials.
const COUNT_LIKE_SEGMENTS = new Set(["count", "total", "attempts", "attempt", "size", "length", "num", "number"]);
const GENERIC_ASSIGN_RE = /(password|passwd|secret|token|api[-_ ]?key)["']?\s*[:=]\s*["']?[^\s&"',}\]]+/gi;
const URL_QUERY_RE = /([?&](?:password|passwd|secret|token|api[-_]?key)=)[^&\s]+/gi;
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/g,
  /sk-(?:ant|proj)-[A-Za-z0-9_-]+/g,
  /sk-[A-Za-z0-9]{10,}/g,
  /gh[pousr]_[A-Za-z0-9]{10,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /xox[bpas]-[A-Za-z0-9-]+/g,
  /npm_[A-Za-z0-9]{20,}/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[^"\s,}]+/gi,
  /Basic\s+[A-Za-z0-9+/=]+/gi,
];

function normalizeKey(key: string): string {
  // Keep letters/numbers only: this removes every Unicode Cf char (U+200B,
  // U+2060, U+00AD, U+061C, …) and every separator (., :, /, -, _, space, …),
  // so "pass.word", "pass:word" and "pass⁠word" all normalize to "password".
  return key.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
}

function keySegments(key: string): string[] {
  // Split the ORIGINAL key on camelCase boundaries and non-alphanumerics:
  // "authToken" -> [auth, token], "api_key" -> [api, key], "APIKey" -> [api, key].
  const spaced = key
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, "$1 $2");
  return spaced
    .split(/[^\p{L}\p{N}]+/u)
    .filter((s) => s.length > 0)
    .map((s) => s.toLowerCase());
}

function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (normalized.length === 0) return false;
  // Exact token (covers pwd/passwd and separator/Cf-obfuscated spellings),
  // and "authkey…" prefixes.
  if (SENSITIVE_EXACT.has(normalized) || normalized.startsWith("authkey")) return true;
  // Compound suffixes: "authToken"/"userToken" end in "token", "myApiKey" in "apikey".
  if (SENSITIVE_SUFFIXES.some((t) => normalized.endsWith(t))) return true;
  const segments = keySegments(key);
  // Trailing count-like segment => aggregate metadata, not a credential value.
  if (segments.length > 1 && COUNT_LIKE_SEGMENTS.has(segments[segments.length - 1] as string)) return false;
  // Any segment is a sensitive token ("tokenizer" != "token", "secretary" != "secret").
  if (segments.some((s) => SENSITIVE_SEGMENTS.has(s))) return true;
  // Consecutive segments joining to a known compound ("api"+"key", "private"+"key").
  for (let i = 0; i < segments.length; i++) {
    let joined = "";
    for (let j = i; j < segments.length && j < i + 3; j++) {
      joined += segments[j];
      if (j > i && SENSITIVE_COMPOUNDS.has(joined)) return true;
    }
  }
  return false;
}

const UNTERMINATED_PRIVATE_KEY_RE = /-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*$/g;

function redactString(value: string): string {
  let out = value.replace(GENERIC_ASSIGN_RE, "$1=[redacted]");
  out = out.replace(URL_QUERY_RE, "$1[redacted]");
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "[redacted]");
  }
  // Unterminated (or scan-window-truncated) PEM block: drop from BEGIN to end
  // of the scanned text so key material can never survive the 10k output cap.
  out = out.replace(UNTERMINATED_PRIVATE_KEY_RE, "[redacted]");
  return out;
}

const MAX_DEPTH = 12;
const MAX_NODES = 2000;
const MAX_STRING_CHARS = 10000;
const MAX_SCAN_CHARS = 64 * 1024;
const MAX_BINARY_BYTES = 64 * 1024;

interface RedactBudget {
  remaining: number;
  truncated: boolean;
}

function truncateString(out: string): string {
  if (out.length <= MAX_STRING_CHARS) return out;
  let end = MAX_STRING_CHARS;
  const boundary = out.charCodeAt(end - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) end--; // never split a surrogate pair
  return out.slice(0, end) + "...[truncated]";
}

function redactStringBounded(value: string): string {
  // Scan at most the first 64KB, then cap output at 10k chars. Patterns past
  // the scan window can never reach the output (it is truncated to 10k), and
  // pattern starts inside the window are consumed by redactString.
  return truncateString(redactString(value.slice(0, MAX_SCAN_CHARS)));
}

function redactKeyName(key: string): string {
  if (redactString(key) !== key) return "[redacted-key]";
  return truncateString(key);
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "unknown";
}

function flagValue(name: string): number | undefined {
  const v = (constants as unknown as Record<string, unknown>)[name];
  return typeof v === "number" ? v : undefined;
}

function redactBinary(bytes: Uint8Array): unknown {
  if (bytes.byteLength > MAX_BINARY_BYTES) return `[binary: ${bytes.byteLength} bytes]`;
  const decoded = new TextDecoder("utf-8").decode(bytes);
  const replacements = decoded.split("\uFFFD").length - 1;
  // Mostly undecodable bytes -> placeholder; otherwise treat as text so
  // embedded secret shapes are redacted rather than re-encoded as numbers.
  if (replacements > Math.max(2, Math.floor(decoded.length * 0.05))) {
    return `[binary: ${bytes.byteLength} bytes]`;
  }
  return redactStringBounded(decoded);
}

function redactValue(value: unknown, seen: Set<object>, depth: number, budget: RedactBudget): unknown {
  // Every visit is charged, including shared-reference revisits (seen is
  // path-scoped, so a DAG re-walks shared subtrees and drains the budget).
  // Exhaustion returns a placeholder without recursing, bounding total work.
  if (budget.remaining <= 0 || depth > MAX_DEPTH) {
    budget.truncated = true;
    return "[truncated]";
  }
  budget.remaining--;
  if (typeof value === "string") return redactStringBounded(value);
  if (typeof value === "bigint") return truncateString(value.toString());
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (value instanceof String) return redactStringBounded(String(value));
  if (ArrayBuffer.isView(value)) {
    return redactBinary(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value instanceof ArrayBuffer) return redactBinary(new Uint8Array(value));
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen, depth + 1, budget));
    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: redactStringBounded(String(value.name ?? "Error")),
        message: redactStringBounded(String(value.message ?? "")),
      };
      if (value.stack !== undefined) out["stack"] = redactStringBounded(String(value.stack));
      if ("cause" in value) out["cause"] = redactValue((value as { cause?: unknown }).cause, seen, depth + 1, budget);
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const outKey = redactKeyName(k);
      const outValue = isSensitiveKey(k) ? "[redacted]" : redactValue(v, seen, depth + 1, budget);
      Object.defineProperty(out, outKey, { value: outValue, enumerable: true, configurable: true, writable: true });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Append-only JSONL log inside <harness>/logs/. Never pass credentials; secrets are deep-redacted before the line is written. */
export class HarnessLogger {
  private readonly dir: string;

  constructor(
    private sink?: (e: LogEvent) => void,
    opts?: { dir?: string },
  ) {
    // Evaluated at construction, so a logger created after import sees the then-current PATHS.logsDir.
    this.dir = opts?.dir ?? PATHS.logsDir;
  }

  private logFileFor(rawId: string): string {
    // Truncate + hash: avoids ENAMETOOLONG for huge ids and filename
    // collisions between ids that sanitize alike (e.g. "a/b" vs "b").
    const base = basename(rawId).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "harness";
    const hash = createHash("sha256").update(rawId).digest("hex").slice(0, 8);
    return join(this.dir, `${base}-${hash}.jsonl`);
  }

  private writeLine(file: string, line: string): void {
    let fd: number | undefined;
    try {
      // Pre-planted symlink/FIFO/socket/device at the predictable filename:
      // skip silently. (lstat reports the link/FIFO itself, not the target.)
      try {
        if (!lstatSync(file).isFile()) return;
      } catch (err) {
        if (errorCode(err) !== "ENOENT") return;
      }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      // O_NOFOLLOW (where available) refuses a symlink swapped in after the
      // lstat; O_NONBLOCK keeps a swapped-in FIFO from hanging the open
      // (writes to regular files ignore O_NONBLOCK; Node has no fcntl to
      // clear it, and the fstat regular-file check below is the real gate).
      let flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND;
      const noFollow = flagValue("O_NOFOLLOW");
      if (noFollow !== undefined) flags |= noFollow;
      const nonBlock = flagValue("O_NONBLOCK");
      if (nonBlock !== undefined) flags |= nonBlock;
      fd = openSync(file, flags, 0o600);
      if (fstatSync(fd).isFile()) {
        try {
          fchmodSync(fd, 0o600);
        } catch {
          /* keep the line; a filesystem that rejects chmod keeps its mode */
        }
        const buf = Buffer.from(line + "\n", "utf8");
        let offset = 0;
        while (offset < buf.length) {
          const written = writeSync(fd, buf, offset, buf.length - offset);
          if (written <= 0) break;
          offset += written;
        }
      }
      // Non-regular file: abort the write silently.
    } catch {
      /* logging must never crash a workflow */
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore close failures */
        }
      }
    }
  }

  log(event: string, fields: Record<string, unknown> = {}): void {
    let e: LogEvent | undefined;
    try {
      // ts/event are owned by the logger; caller-supplied copies cannot spoof them.
      const safeFields: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fields)) {
        if (k !== "ts" && k !== "event") safeFields[k] = v;
      }
      const built: LogEvent = { ts: new Date().toISOString(), event, ...safeFields };
      e = built;
      const rawId = String(safeFields.workflowId ?? "harness");
      let line: string;
      try {
        const budget: RedactBudget = { remaining: MAX_NODES, truncated: false };
        const redacted = redactValue(built, new Set(), 0, budget) as Record<string, unknown>;
        if (budget.truncated) redacted["_truncated"] = true;
        line = JSON.stringify(redacted);
      } catch {
        // Still leave a parseable audit line behind.
        line = JSON.stringify({ ts: new Date().toISOString(), event: "log_error" });
      }
      this.writeLine(this.logFileFor(rawId), line);
    } catch {
      // Residual failure (e.g. RangeError from a hostile getter during the
      // field sweep): still try to leave a fallback audit line behind.
      try {
        let rawId = "harness";
        try {
          const raw = (fields as Record<string, unknown> | null)?.["workflowId"];
          if (raw !== undefined && raw !== null) rawId = String(raw);
        } catch {
          /* keep the default filename */
        }
        const fallback = JSON.stringify({ ts: new Date().toISOString(), event: "log_error" });
        this.writeLine(this.logFileFor(rawId), fallback);
      } catch {
        /* logging must never crash a workflow */
      }
    }
    try {
      if (e !== undefined) this.sink?.(e);
    } catch {
      /* a broken sink must never crash a workflow either */
    }
  }
}
