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

const { createGuardedToolDefinitions, PiSdkRunner } = await import("../dist/runtime/pi-runtime.js");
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

// Prompt-timeout tests (HAQI_PROMPT_TIMEOUT_MS) live at the end of this file:
// they drive PiSdkRunner with a faux provider via the modelRuntime seam.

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

// --- round 4: bash guard expansions ---------------------------------------

test("guarded bash denies quote-concatenated .env read (cat .''env)", async () => {
  const target = makeTmp("haqi-guard-target-");
  writeFileSync(join(target, ".env"), "QUOTE_JOIN_SECRET=do-not-leak\n");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "cat .''env" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /secret/);
  assert.equal(toolText(res).includes("do-not-leak"), false);
});

test("guarded bash denies ${HAQI_HOME:-$PI_CODING_AGENT_DIR}/*.json expansion", async () => {
  const target = makeTmp("haqi-guard-target-");
  mkdirSync(PATHS.agentDir, { recursive: true });
  writeFileSync(join(PATHS.agentDir, "auth.json"), "GUARD_AGENT_SECRET");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "cat ${HAQI_HOME:-$PI_CODING_AGENT_DIR}/*.json" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /secret-looking/);
  assert.equal(toolText(res).includes("GUARD_AGENT_SECRET"), false);
});

test("guarded bash denies cp .e* glob that would copy .env (no copy happens)", async () => {
  const target = makeTmp("haqi-guard-target-");
  writeFileSync(join(target, ".env"), "GLOB_SECRET_VALUE\n");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "cp .e* stolen/" }, target);
  assert.equal(res.isError, true);
  assert.deepEqual(readdirSync(target).sort(), [".env"], "cp must not have created stolen/ or any copy");
});

test("symlink chain link/auth.json denied via guarded read and bash", async () => {
  const target = makeTmp("haqi-guard-target-");
  mkdirSync(PATHS.agentDir, { recursive: true });
  writeFileSync(PATHS.authPath, "SECRET_AUTH_TOKEN_VALUE");
  symlinkSync(PATHS.agentDir, join(target, "link"), "dir");
  const tools = createGuardedToolDefinitions(target, false);

  const read = findTool(tools, "read");
  const readRes = await execTool(read, { path: "link/auth.json" }, target);
  assert.equal(readRes.isError, true);
  assert.match(toolText(readRes), /secret/);
  assert.equal(toolText(readRes).includes("SECRET_AUTH_TOKEN_VALUE"), false);

  const bash = findTool(tools, "bash");
  const bashRes = await execTool(bash, { command: "cat link/auth.json" }, target);
  assert.equal(bashRes.isError, true);
  assert.equal(toolText(bashRes).includes("SECRET_AUTH_TOKEN_VALUE"), false);
});

test("guarded bash denies flag-interleaved gh pr create and npm publish", async () => {
  const target = makeTmp("haqi-guard-target-");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  for (const command of ["gh --repo o/r pr create --title x", "npm --loglevel error publish"]) {
    const res = await execTool(bash, { command }, target);
    assert.equal(res.isError, true, `"${command}" must be denied`);
    assert.match(toolText(res), /never-allowed/);
  }
});

test("guarded bash denies /proc/self/environ", async () => {
  const target = makeTmp("haqi-guard-target-");
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "cat /proc/self/environ" }, target);
  assert.equal(res.isError, true);
  assert.match(toolText(res), /\/proc/);
});

test("guarded bash allows echo \"git push\" and git commit -m mentioning git push", async () => {
  const target = makeTmp("haqi-guard-git-");
  execFileSync("git", ["init", "-b", "main", target], { encoding: "utf8" });
  execFileSync("git", ["-C", target, "config", "user.email", "test@example.invalid"]);
  execFileSync("git", ["-C", target, "config", "user.name", "Test"]);
  writeFileSync(join(target, "file.txt"), "content\n");
  execFileSync("git", ["-C", target, "add", "."]);
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");

  const echoRes = await execTool(bash, { command: 'echo "git push"' }, target);
  assert.notEqual(echoRes.isError, true, `quoted echo mention must be allowed: ${JSON.stringify(echoRes)}`);
  assert.ok(toolText(echoRes).includes("git push"));

  const commitRes = await execTool(bash, { command: 'git commit -m "docs about git push"' }, target);
  assert.notEqual(commitRes.isError, true, `commit message mentioning git push must be allowed: ${JSON.stringify(commitRes)}`);
  assert.equal(execFileSync("git", ["-C", target, "log", "-1", "--format=%s"], { encoding: "utf8" }).trim(), "docs about git push");
});

test("guarded bash allows npm test in a temp target", async () => {
  const target = makeTmp("haqi-guard-npm-");
  writeFileSync(
    join(target, "package.json"),
    JSON.stringify({ name: "x", scripts: { test: "node -e \"console.log('npm-test-ok')\"" } }),
  );
  const bash = findTool(createGuardedToolDefinitions(target, false), "bash");
  const res = await execTool(bash, { command: "npm test" }, target);
  assert.notEqual(res.isError, true, `npm test must be allowed: ${JSON.stringify(res)}`);
  assert.ok(toolText(res).includes("npm-test-ok"));
});

// --- round 4: logger --------------------------------------------------------

test("logger redacts pass.word but preserves tokenizerCount on disk", () => {
  const dir = makeTmp("haqi-logger-r4-");
  const logger = new HarnessLogger(() => {}, { dir });
  logger.log("evt", { workflowId: "wf-logger-r4", "pass.word": "supersecretvalue", tokenizerCount: 42 });
  let combined = "";
  let parsedLine = null;
  for (const file of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      combined += line + "\n";
      const parsed = JSON.parse(line);
      if (parsed.tokenizerCount !== undefined) parsedLine = parsed;
    }
  }
  assert.ok(parsedLine, "log line with tokenizerCount must exist");
  assert.equal(parsedLine["pass.word"], "[redacted]");
  assert.equal(parsedLine.tokenizerCount, 42, "count-like aggregate must be preserved");
  assert.equal(combined.includes("supersecretvalue"), false);
});

test("logger does not hang on a pre-planted FIFO log path", () => {
  const dir = makeTmp("haqi-logger-fifo-");
  const logger = new HarnessLogger(() => {}, { dir });
  logger.log("first", { workflowId: "wf-fifo-test", msg: "first" });
  const files = readdirSync(dir);
  assert.equal(files.length, 1, "first log must create exactly one file");
  const fifoPath = join(dir, files[0]);
  rmSync(fifoPath, { force: true });
  execFileSync("mkfifo", [fifoPath]);
  try {
    const t0 = Date.now();
    logger.log("second", { workflowId: "wf-fifo-test", msg: "second" });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `logging to a FIFO path must not hang (took ${elapsed}ms)`);
  } finally {
    rmSync(fifoPath, { force: true });
  }
});

// --- prompt timeout (HAQI_PROMPT_TIMEOUT_MS) via faux provider ----------------
// PiSdkRunner is driven with an injected ModelRuntime carrying a faux
// provider (PiRuntimeOptions.modelRuntime seam). The factory branches on
// model.id; each call consumes one scripted step from the faux queue.

const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const { fauxProvider, fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

const fauxFactory = (_context, options, _state, model) => {
  const signal = options?.signal;
  switch (model?.id) {
    case "hang-ignore":
      return new Promise(() => {}); // never settles, even on abort
    case "hang-respect":
      // Resolves (empty) only when the abort signal fires; never otherwise.
      return new Promise((resolve) => {
        if (!signal) return;
        if (signal.aborted) resolve(fauxAssistantMessage(""));
        else signal.addEventListener("abort", () => resolve(fauxAssistantMessage("")), { once: true });
      });
    case "short-respect":
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fauxAssistantMessage("slow hello")), 300);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve(fauxAssistantMessage(""));
          },
          { once: true },
        );
      });
    default:
      return fauxAssistantMessage("hello faux");
  }
};

const faux = fauxProvider({
  api: "faux",
  provider: "faux",
  models: [{ id: "hello" }, { id: "hang-respect" }, { id: "hang-ignore" }, { id: "short-respect" }],
});
faux.setResponses(Array.from({ length: 32 }, () => fauxFactory));
// Own auth/models paths: PATHS.authPath is polluted with garbage content by
// the hardlink test above, which would poison runtime auth resolution.
const fauxHome = makeTmp("haqi-faux-home-");
const fauxRuntime = await ModelRuntime.create({ authPath: join(fauxHome, "auth.json"), modelsPath: join(fauxHome, "models.json") });
fauxRuntime.registerNativeProvider(faux.provider);

async function runFaux(modelId, timeoutMs) {
  const prev = process.env.HAQI_PROMPT_TIMEOUT_MS;
  process.env.HAQI_PROMPT_TIMEOUT_MS = String(timeoutMs);
  const runner = new PiSdkRunner({ model: `faux/${modelId}`, modelRuntime: fauxRuntime });
  const target = makeTmp("haqi-timeout-target-");
  const t0 = Date.now();
  try {
    const result = await runner.run({
      agentId: "matt",
      phase: "investigate",
      task: "say hello",
      targetCwd: target,
      workflowId: "wf-prompt-timeout-test",
    });
    return { elapsed: Date.now() - t0, result };
  } catch (error) {
    return { elapsed: Date.now() - t0, error };
  } finally {
    if (prev === undefined) delete process.env.HAQI_PROMPT_TIMEOUT_MS;
    else process.env.HAQI_PROMPT_TIMEOUT_MS = prev;
  }
}

test("prompt timeout: normal faux response resolves quickly with its text", async () => {
  const { elapsed, result, error } = await runFaux("hello", 5000);
  assert.equal(error, undefined, `expected success, got ${error}`);
  assert.ok(result.text.includes("hello faux"), `expected faux text, got ${JSON.stringify(result.text)}`);
  assert.ok(elapsed < 5000, `normal response must be fast, took ${elapsed}ms`);
});

test("prompt timeout: 300ms response resolves with timeout 0 (disabled) but rejects at 100ms", async () => {
  const disabled = await runFaux("short-respect", 0);
  assert.equal(disabled.error, undefined, `timeout=0 must disable, got ${disabled.error}`);
  assert.ok(disabled.result.text.includes("slow hello"));

  const timed = await runFaux("short-respect", 100);
  assert.ok(timed.error, "300ms response with a 100ms timeout must reject");
  assert.match(String(timed.error?.message ?? timed.error), /timed out/);
  assert.ok(timed.elapsed < 5000, `must reject fast, took ${timed.elapsed}ms`);
});

test("prompt timeout: hang-respect (settles empty on abort) still rejects /timed out/ at 200ms", async () => {
  const { elapsed, error } = await runFaux("hang-respect", 200);
  assert.ok(error, "a prompt that settles empty on abort must not resolve as success after timeout");
  assert.match(String(error?.message ?? error), /timed out/);
  assert.ok(elapsed < 5000, `must reject quickly, took ${elapsed}ms`);
});

test("prompt timeout: hang-ignore (never settles) rejects after abort+settle grace", async () => {
  const { elapsed, error } = await runFaux("hang-ignore", 200);
  assert.ok(error, "a never-settling prompt must reject, not hang forever");
  assert.match(String(error?.message ?? error), /timed out/);
  // 200ms timeout + 10s abort grace + 5s settle grace ≈ 15.2s by design.
  assert.ok(elapsed < 20_000, `must reject within the grace budget, took ${elapsed}ms`);
  assert.ok(elapsed >= 4000, `must actually wait out the grace, took ${elapsed}ms`);
});
