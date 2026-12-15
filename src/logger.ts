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
 * Secret-looking substrings redacted from the serialized JSON line written to
 * disk. Line-level regex only (no deep redaction of the event object); the
 * optional sink still receives the original event.
 */
const SECRET_RE =
  /(sk-[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|Bearer\s+\S+|api[_-]?key["']?\s*[:=]\s*\S+)/gi;

/** Append-only JSONL log inside <harness>/logs/. Never pass credentials; secret-looking substrings are redacted from the written line. */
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
    const e: LogEvent = { ts: new Date().toISOString(), event, ...fields };
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const rawId = String(fields.workflowId ?? "harness");
      const safeId = basename(rawId).replace(/[^A-Za-z0-9_-]/g, "_") || "harness";
      const file = join(this.dir, `${safeId}.jsonl`);
      const line = JSON.stringify(e).replace(SECRET_RE, "[redacted]");
      appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch {
      /* logging must never crash a workflow */
    }
    this.sink?.(e);
  }
}
