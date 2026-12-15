import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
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
 * 1. Keys matching SENSITIVE_KEY_RE have their whole value replaced.
 * 2. String values have known secret shapes (SECRET_PATTERNS) replaced.
 * The optional sink still receives the original (unredacted) event.
 */
const SENSITIVE_KEY_RE = /password|secret|token|authorization|api[-_]?key/i;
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
  /api[-_]?key["']?\s*[:=]\s*[^"\s,}]+/gi,
];

function redactString(value: string): string {
  let out = value;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, "[redacted]");
  }
  return out;
}

function redactValue(value: unknown, seen: Set<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? "[redacted]" : redactValue(v, seen);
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

  log(event: string, fields: Record<string, unknown> = {}): void {
    // ts/event are owned by the logger; caller-supplied copies cannot spoof them.
    const safeFields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (k !== "ts" && k !== "event") safeFields[k] = v;
    }
    const e: LogEvent = { ts: new Date().toISOString(), event, ...safeFields };
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const rawId = String(safeFields.workflowId ?? "harness");
      // Truncate + hash: avoids ENAMETOOLONG for huge ids and filename
      // collisions between ids that sanitize alike (e.g. "a/b" vs "b").
      const base = basename(rawId).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100) || "harness";
      const hash = createHash("sha256").update(rawId).digest("hex").slice(0, 8);
      const file = join(this.dir, `${base}-${hash}.jsonl`);
      let line: string;
      try {
        line = JSON.stringify(redactValue(e, new Set()));
      } catch {
        // e.g. BigInt values: still leave a parseable audit line behind.
        line = JSON.stringify({ ts: new Date().toISOString(), event: "log_error" });
      }
      appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch {
      /* logging must never crash a workflow */
    }
    try {
      this.sink?.(e);
    } catch {
      /* a broken sink must never crash a workflow either */
    }
  }
}
