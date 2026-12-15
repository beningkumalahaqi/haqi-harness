import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { PATHS } from "./paths.js";

export interface LogEvent {
  ts: string;
  workflowId?: string;
  agent?: string;
  event: string;
  [key: string]: unknown;
}

/** Append-only JSONL log inside <harness>/logs/. Never writes secrets (callers must not pass credentials). */
export class HarnessLogger {
  constructor(private sink?: (e: LogEvent) => void) {}

  log(event: string, fields: Record<string, unknown> = {}): void {
    const e: LogEvent = { ts: new Date().toISOString(), event, ...fields };
    try {
      mkdirSync(PATHS.logsDir, { recursive: true });
      const file = join(PATHS.logsDir, `${String(fields.workflowId ?? "harness")}.jsonl`);
      appendFileSync(file, JSON.stringify(e) + "\n");
    } catch {
      /* logging must never crash a workflow */
    }
    this.sink?.(e);
  }
}
