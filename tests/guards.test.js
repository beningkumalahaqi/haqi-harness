import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Isolation: HAQI_HOME must be set BEFORE any dist module is imported, because
// src/paths.ts evaluates PATHS at module load (see workflow.test.js).
const tmpDirs = [];
function makeTmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
const haqiHome = makeTmp("haqi-guards-home-");
process.env.HAQI_HOME = haqiHome;
after(() => {
  rmSync(haqiHome, { recursive: true, force: true });
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const { createGuardedToolDefinitions } = await import("../dist/runtime/pi-runtime.js");
const { PATHS } = await import("../dist/paths.js");
const { HarnessLogger } = await import("../dist/logger.js");

function toolText(res) {
  return (res?.content ?? []).map((b) => b.text ?? "").join("\n");
}
async function execTool(tool, params, cwd) {
  // Minimal ctx: pi's bash tool reads ctx.sessionManager when exposing the
  // session environment; the other tools only need cwd.
  const ctx = { cwd, sessionManager: { getSessionId: () => "test-session", getSessionFile: () => undefined } };
  return tool.execute("call-1", params, undefined, undefined, ctx);
}
function findTool(tools, name) {
  const tool = tools.find((t) => t.name === name);
  assert.ok(tool, `guarded tools must include "${name}"`);
  return tool;
}

test("guarded bash denies git push (never-allowed operation)", async () => {
  const target = makeTmp("haqi-guard-target-");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "git push origin main" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /never-allowed/);
});

test("guarded bash denies reading .env and does not leak its contents", async () => {
  const target = makeTmp("haqi-guard-target-");
  writeFileSync(join(target, ".env"), "SECRET_ENV_VALUE=do-not-leak\n");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "cat .env" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /secret-looking/);
  assert.equal(toolText(res).includes("do-not-leak"), false);
});

test("guarded bash allows an ordinary echo", async () => {
  const target = makeTmp("haqi-guard-target-");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "echo ok-marker" }, target);
  assert.notEqual(res.isError, true);
  assert.ok(toolText(res).includes("ok-marker"), `expected ok-marker in ${JSON.stringify(res)}`);
});

test("guarded write contained to target even in implement phase; inside write succeeds", async () => {
  const root = makeTmp("haqi-guard-write-");
  const target = join(root, "project");
  mkdirSync(target, { recursive: true });
  const write = findTool(createGuardedToolDefinitions(target, false), "write");

  const outside = await execTool(write, { path: "../escape.ts", content: "evil" }, target);
  assert.equal(outside.isError, true);
  assert.match(toolText(outside), /outside the target/);
  assert.equal(existsSync(join(root, "escape.ts")), false, "escape file must not be created");

  const inside = await execTool(write, { path: "inside.ts", content: "hello" }, target);
  assert.notEqual(inside.isError, true, `inside write should succeed: ${JSON.stringify(inside)}`);
  assert.equal(readFileSync(join(target, "inside.ts"), "utf8"), "hello");
});

test("guarded read denies a hardlink to the isolated auth.json under an innocent name", async () => {
  const target = makeTmp("haqi-guard-target-");
  mkdirSync(PATHS.agentDir, { recursive: true });
  writeFileSync(PATHS.authPath, "SECRET_AUTH_TOKEN_VALUE");
  linkSync(PATHS.authPath, join(target, "innocent.txt"));
  const read = findTool(createGuardedToolDefinitions(target, false), "read");
  const res = await execTool(read, { path: "innocent.txt" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /hardlinked/);
  assert.equal(toolText(res).includes("SECRET_AUTH_TOKEN_VALUE"), false);
});

// TODO: HAQI_PROMPT_TIMEOUT_MS (pi-runtime.ts promptTimeoutMs + session.prompt
// race) cannot be unit-tested without an injectable fake session / a model;
// promptTimeoutMs is not exported. Revisit if a session factory is injected.
test.skip("prompt timeout aborts a hung session (HAQI_PROMPT_TIMEOUT_MS) — needs injectable fake session", () => {});

test("logger redacts secrets in the JSONL file but the sink still receives the original event", () => {
  const dir = makeTmp("haqi-logger-");
  const seen = [];
  const logger = new HarnessLogger((e) => seen.push(e), { dir });
  logger.log("evt", {
    workflowId: "wf-logger-test",
    apiKey: "sk-ant-secret12345",
    nested: { token: "hunter2secret", note: "Bearer abcdefghij1234" },
    aws: "AKIAIOSFODNN7EXAMPLE",
    plain: "visible",
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].apiKey, "sk-ant-secret12345", "sink receives the original (unredacted) event");
  assert.equal(seen[0].nested.token, "hunter2secret");

  const files = readdirSync(dir);
  assert.ok(files.length >= 1, "logger must write a JSONL file");
  let combined = "";
  for (const file of files) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      JSON.parse(line); // every line must remain valid JSON after redaction
      combined += line + "\n";
    }
  }
  for (const secret of ["sk-ant-secret12345", "hunter2secret", "abcdefghij1234", "AKIAIOSFODNN7EXAMPLE"]) {
    assert.equal(combined.includes(secret), false, `secret "${secret}" must not appear in the log file`);
  }
  assert.ok(combined.includes("[redacted]"));
  assert.ok(combined.includes("visible"));
});

test("loadDotEnv denylist: .env cannot set HAQI_HOME/HAQI_BROWSER_CMD/NODE_OPTIONS/PI_CODING_AGENT_DIR", () => {
  const repoDotEnv = join(repoRoot, ".env");
  const backup = existsSync(repoDotEnv) ? readFileSync(repoDotEnv, "utf8") : null;
  const script = [
    `const { loadDotEnv } = await import(process.env.HAQI_TEST_PATHS);`,
    `loadDotEnv();`,
    `console.log(JSON.stringify({`,
    `  HAQI_HOME: process.env.HAQI_HOME ?? null,`,
    `  HAQI_BROWSER_CMD: process.env.HAQI_BROWSER_CMD ?? null,`,
    `  NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,`,
    `  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,`,
    `  HAQI_MODEL: process.env.HAQI_MODEL ?? null,`,
    `}));`,
  ].join("\n");
  try {
    writeFileSync(
      repoDotEnv,
      [
        "HAQI_HOME=/tmp/evil-haqi-home",
        "HAQI_BROWSER_CMD=/tmp/evil-cmd",
        "NODE_OPTIONS=--require /tmp/evil.js",
        "PI_CODING_AGENT_DIR=/tmp/evil-agent",
        "HAQI_MODEL=test-model-from-dotenv",
        "",
      ].join("\n"),
    );
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 60_000,
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: haqiHome,
        HAQI_TEST_PATHS: pathToFileURL(join(repoRoot, "dist", "paths.js")).href,
      },
    });
    const parsed = JSON.parse(out.trim().split("\n").at(-1));
    assert.equal(parsed.HAQI_HOME, null, ".env must not set HAQI_HOME (denylist)");
    assert.equal(parsed.HAQI_BROWSER_CMD, null, ".env must not set HAQI_BROWSER_CMD (denylist)");
    assert.equal(parsed.NODE_OPTIONS, null, ".env allowlist must reject NODE_OPTIONS");
    assert.equal(parsed.PI_CODING_AGENT_DIR, null, ".env allowlist must reject PI_CODING_AGENT_DIR");
    assert.equal(parsed.HAQI_MODEL, "test-model-from-dotenv", "allowlisted HAQI_* keys still load");
  } finally {
    if (backup === null) rmSync(repoDotEnv, { force: true });
    else writeFileSync(repoDotEnv, backup);
  }
});

test("symlinked HAQI_HOME is canonicalized once at import (deepest existing ancestor realpath)", () => {
  const root = makeTmp("haqi-canon-");
  const real = join(root, "real");
  mkdirSync(real, { recursive: true });
  const link = join(root, "link");
  symlinkSync(real, link, "dir");
  const script = [
    `const { PATHS } = await import(process.env.HAQI_TEST_PATHS);`,
    `console.log(JSON.stringify({ dataRoot: PATHS.dataRoot }));`,
  ].join("\n");
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      HAQI_HOME: join(link, "sub"),
      HAQI_TEST_PATHS: pathToFileURL(join(repoRoot, "dist", "paths.js")).href,
    },
  });
  const parsed = JSON.parse(out.trim().split("\n").at(-1));
  assert.equal(parsed.dataRoot, join(realpathSync(real), "sub"));
});
