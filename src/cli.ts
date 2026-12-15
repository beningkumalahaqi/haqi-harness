#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { AGENTS, SPECIALISTS, type SpecialistId } from "./agents.js";
import { agentBrowserVerifier, noBrowserVerifier } from "./browser.js";
import { HarnessLogger } from "./logger.js";
import { agentsSummary, formatReview, skillsSummary } from "./orchestrator.js";
import { ensureDirs, loadDotEnv, PATHS, resolveTargetCwd } from "./paths.js";
import { createPr, previewPr } from "./pr.js";
import { MockRunner } from "./runtime/mock-runner.js";
import { PiSdkRunner } from "./runtime/pi-runtime.js";
import type { SpecialistRunner } from "./runtime/runner-types.js";
import { loadAgentSkills } from "./skills.js";
import { discoverChecks } from "./verification.js";
import { WorkflowController } from "./workflow-controller.js";
import { loadWorkflow, saveWorkflow, transition, type WorkflowRecord } from "./workflow-state.js";

interface Flags {
  positional: string[];
  agent?: SpecialistId;
  cwd?: string;
  model?: string;
  mock: boolean;
  approvePlan?: boolean;
  noApprovePlan: boolean;
  browser?: boolean;
  allowE2e: boolean;
  yes: boolean;
  dryRun: boolean;
}

function parseFlags(args: string[]): Flags {
  const f: Flags = { positional: [], mock: false, noApprovePlan: false, allowE2e: false, yes: false, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i] ?? "";
    if (a === "--agent") f.agent = next() as SpecialistId;
    else if (a.startsWith("--agent=")) f.agent = a.slice(8) as SpecialistId;
    else if (a === "--cwd") f.cwd = next();
    else if (a.startsWith("--cwd=")) f.cwd = a.slice(6);
    else if (a === "--model") f.model = next();
    else if (a.startsWith("--model=")) f.model = a.slice(8);
    else if (a === "--mock") f.mock = true;
    else if (a === "--approve-plan") f.approvePlan = true;
    else if (a === "--no-approve-plan") f.noApprovePlan = true;
    else if (a === "--browser") f.browser = true;
    else if (a === "--no-browser") f.browser = false;
    else if (a === "--allow-e2e") f.allowE2e = true;
    else if (a === "--yes" || a === "-y") f.yes = true;
    else if (a === "--dry-run") f.dryRun = true;
    else if (a.startsWith("-")) throw new Error(`Unknown flag: ${a}`);
    else f.positional.push(a);
  }
  if (f.agent && !SPECIALISTS.includes(f.agent)) throw new Error(`--agent must be one of: ${SPECIALISTS.join(", ")}`);
  return f;
}

function makeController(flags: Flags): WorkflowController {
  const useMock = flags.mock || process.env.HAQI_MOCK === "1" || process.env.HAQI_RUNTIME === "mock";
  const runner: SpecialistRunner = useMock
    ? new MockRunner()
    : new PiSdkRunner({ model: flags.model ?? process.env.HAQI_MODEL, thinking: process.env.HAQI_THINKING });
  return new WorkflowController({
    runner,
    browserVerifier: flags.browser === false ? noBrowserVerifier : agentBrowserVerifier,
    logger: new HarnessLogger((e) => {
      if (process.env.HAQI_QUIET !== "1") console.error(`  [${e.state ?? e.event}]`);
    }),
  });
}

function runOptions(flags: Flags, mode: "implement" | "plan" = "implement") {
  return {
    agent: flags.agent,
    targetCwd: resolveTargetCwd(flags.cwd ? resolve(flags.cwd) : undefined),
    requirePlanApproval: flags.noApprovePlan ? false : flags.approvePlan ? true : undefined,
    browserEnabled: flags.browser,
    allowE2e: flags.allowE2e,
    mode,
  };
}

function printRecord(record: WorkflowRecord | null): void {
  console.log(formatReview(record));
}

async function cmdRun(task: string, flags: Flags): Promise<void> {
  if (!task.trim()) throw new Error('Usage: haqi run "<task>" [--agent karpathy|matt|pstack] [--cwd <dir>] [--mock]');
  const controller = makeController(flags);
  const record = await controller.start(task, runOptions(flags));
  console.log(`\nRouted to ${record.agent} — ${record.routeReason}`);
  printRecord(record);
  if (record.state === "awaiting_plan_approval") console.log("\nPaused for plan approval: `haqi resume --approve-plan` to implement.");
}

async function cmdPlan(task: string, flags: Flags): Promise<void> {
  if (!task.trim()) throw new Error('Usage: haqi plan "<task>"');
  const controller = makeController(flags);
  const record = await controller.planOnly(task, runOptions(flags, "plan"));
  console.log(`\nRouted to ${record.agent} — ${record.routeReason}\n`);
  printRecord(record);
}

async function cmdResume(flags: Flags): Promise<void> {
  const controller = makeController(flags);
  const record = await controller.resume({ approvePlan: flags.approvePlan });
  printRecord(record);
}

async function cmdPr(flags: Flags): Promise<void> {
  const record = loadWorkflow();
  if (!record) throw new Error("No workflow. Run a task first.");
  if (record.state !== "awaiting_manual_review" && record.state !== "creating_pr") {
    throw new Error(`PR creation requires state=awaiting_manual_review (current: ${record.state}).`);
  }
  const preview = await previewPr(record);
  console.log(`PR preview (branch ${preview.branch} -> ${preview.targetBranch}):`);
  console.log(`  title: ${preview.title}`);
  console.log(`  files: ${preview.changedFiles.join(", ") || "(none)"}`);
  if (preview.diffstat) console.log(preview.diffstat);
  if (preview.blockers.length) {
    console.log(`  BLOCKERS: ${preview.blockers.join("; ")}`);
    if (flags.yes) throw new Error("Cannot create PR until blockers are resolved.");
    return;
  }
  if (flags.dryRun) {
    console.log("\n--dry-run: no PR created.");
    return;
  }
  if (!flags.yes) {
    console.log("\nNo PR created. Re-run with `haqi pr --yes` to explicitly authorize push + PR creation.");
    return;
  }
  // Explicit authorization path.
  record.config.prAuthorized = true;
  transition(record, "creating_pr", "explicitly authorized via `haqi pr --yes`");
  saveWorkflow(record);
  const controller = makeController(flags);
  void controller;
  try {
    const { url } = await createPr(record);
    record.prUrl = url;
    transition(record, "completed", `PR created: ${url}`);
    saveWorkflow(record);
    console.log(`\nPR created: ${url}`);
  } catch (err) {
    try { transition(record, "awaiting_manual_review", "PR creation failed; back to review"); } catch { /* keep state */ }
    saveWorkflow(record);
    throw err;
  }
}

/** Launch the user's existing `pi` binary, fully isolated to this harness. */
function cmdPi(flags: Flags, extra: string[]): void {
  const agent = (flags.agent ?? "main") as keyof typeof AGENTS;
  const def = AGENTS[agent];
  const env = { ...process.env, PI_CODING_AGENT_DIR: PATHS.agentDir, PI_OFFLINE: process.env.PI_OFFLINE ?? "1" };
  const args: string[] = [
    "--no-context-files", // no global or parent AGENTS.md discovery
    "--no-extensions", // no global/project extensions
    "--no-prompt-templates",
    "--no-themes",
    "--session-dir", join(PATHS.sessionsDir, agent),
    "--append-system-prompt", join(PATHS.agentsDir, def.promptFile),
  ];
  // Explicit per-agent skills only (main: none). --no-skills + explicit --skill paths.
  args.push("--no-skills");
  if (def.skillsSubdir) {
    for (const s of loadAgentSkills(agent)) args.push("--skill", s.baseDir);
  }
  if (flags.model) args.push("--model", flags.model);
  if (flags.cwd) args.push("--cwd", resolve(flags.cwd));
  args.push(...extra);
  console.error(`[haqi] launching pi for agent=${agent} with PI_CODING_AGENT_DIR=${PATHS.agentDir} (isolated; global ~/.pi untouched)`);
  const child = spawn("pi", args, { stdio: "inherit", env, cwd: flags.cwd ? resolve(flags.cwd) : process.cwd() });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => {
    console.error(`Failed to launch pi: ${err.message}. Is pi on PATH? (\`which pi\`)`);
    process.exit(127);
  });
}

function cmdAuth(extra: string[]): void {
  const env = { ...process.env, PI_CODING_AGENT_DIR: PATHS.agentDir };
  const child = spawn("pi", ["auth", ...extra], { stdio: "inherit", env });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => {
    console.error(`Failed to launch pi auth: ${err.message}`);
    process.exit(127);
  });
}

async function cmdDoctor(flags: Flags): Promise<void> {
  const target = resolveTargetCwd(flags.cwd ? resolve(flags.cwd) : undefined);
  console.log("Haqi Harness doctor");
  console.log(`  harness root:    ${PATHS.root}`);
  console.log(`  isolated agent:  ${PATHS.agentDir} (PI_CODING_AGENT_DIR equivalent; global ~/.pi/agent is NOT read by SDK runs)`);
  console.log(`  local auth file: ${existsSync(PATHS.authPath) ? "present (.pi-agent/auth.json)" : "absent — run \`haqi auth login\` or set a provider API key env var"}`);
  console.log(`  .pi-agent/settings.json used only by \`haqi pi\` subprocess mode: ${existsSync(join(PATHS.agentDir, "settings.json"))}`);
  console.log(`  target cwd:      ${target}`);
  const checks = discoverChecks(target, flags.allowE2e);
  console.log(`  target checks:   ${checks.scripts.join(", ") || "(none whitelisted)"}${checks.blocked.length ? `; blocked E2E: ${checks.blocked.join(", ")}` : ""}`);
  for (const id of ["main", "pstack", "matt", "karpathy"] as const) {
    const n = loadAgentSkills(id).length;
    console.log(`  skills[${id}]: ${n}`);
  }
  const { execSync } = await import("node:child_process");
  try {
    console.log(`  pi binary:       ${execSync("which pi").toString().trim()} (${execSync("pi --version").toString().trim()})`);
  } catch {
    console.log("  pi binary:       not found on PATH (SDK runs still work via npm dependency)");
  }
  console.log(`  runtime mode:    ${flags.mock || process.env.HAQI_RUNTIME === "mock" ? "mock" : "pi-sdk"}  model: ${flags.model ?? process.env.HAQI_MODEL ?? "(first available)"}`);
}

async function cmdStart(flags: Flags): Promise<void> {
  if (!process.stdin.isTTY) {
    console.log("haqi start is interactive. Non-TTY detected — showing help. Use: haqi run \"<task>\"");
    printHelp();
    return;
  }
  console.log("Haqi Harness — interactive. Commands: run <task> | plan <task> | status | review | resume --approve-plan | agents | skills | exit");
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "haqi> " });
  rl.prompt();
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); continue; }
    if (trimmed === "exit" || trimmed === "quit") break;
    try {
      const [cmd, ...rest] = trimmed.split(/\s+/);
      const task = rest.join(" ").replace(/^"|"$/g, "");
      if (cmd === "run") await cmdRun(task, flags);
      else if (cmd === "plan") await cmdPlan(task, flags);
      else if (cmd === "status" || cmd === "review") printRecord(loadWorkflow());
      else if (cmd === "resume") await cmdResume({ ...flags, approvePlan: trimmed.includes("--approve-plan") ? true : flags.approvePlan });
      else if (cmd === "agents") console.log(agentsSummary());
      else if (cmd === "skills") console.log(skillsSummary());
      else console.log(`Unknown command "${cmd}". Try: run/plan/status/review/resume/agents/skills/exit`);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    rl.prompt();
  }
}

function printHelp(): void {
  console.log(`Haqi Harness — project-local Pi orchestrator (Main routes; Pstack/Matt/Karpathy specialise)

Commands:
  haqi start                          Interactive loop
  haqi run "<task>" [flags]           Route + implement behind workflow gates (stops at manual review)
  haqi plan "<task>" [flags]          Investigate + plan only (no implementation)
  haqi resume [--approve-plan]        Resume paused workflow (plan approval / interrupted)
  haqi status                         Show active workflow + state
  haqi review                         Show changes/checks awaiting manual review
  haqi pr [--yes|--dry-run]           Preview PR; --yes explicitly authorizes push + PR creation
  haqi agents                         Agents + skill inventories
  haqi skills                         All local skills + sources
  haqi pi --agent=main|pstack|matt|karpathy   Launch isolated pi CLI for one agent
  haqi auth [args]                    pi auth against the LOCAL agent dir (.pi-agent/auth.json)
  haqi doctor                         Isolation/runtime diagnostics

Flags: --agent <id>  --cwd <dir>  --model provider/id  --mock  --approve-plan/--no-approve-plan
       --browser/--no-browser  --allow-e2e (never needed for normal runs)

Env: HAQI_MODEL, HAQI_THINKING, HAQI_MOCK=1, HAQI_BROWSER_URL, provider keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, ...)
Isolation: SDK runs use .pi-agent/ + custom ResourceLoader; global ~/.pi/agent is never read or written.`);
}

async function main(): Promise<void> {
  ensureDirs();
  loadDotEnv();
  const argv = process.argv.slice(2);
  const command = argv[0] ?? "help";
  const rest = argv.slice(1);
  let flags: Flags;
  if (command === "pi") {
    // Pi passthrough: only extract haqi's own flags; everything else goes to pi untouched.
    flags = { positional: [], mock: false, noApprovePlan: false, allowE2e: false, yes: false, dryRun: false };
    const passthrough: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--agent") flags.agent = rest[++i] as SpecialistId;
      else if (a.startsWith("--agent=")) flags.agent = a.slice(8) as SpecialistId;
      else if (a === "--cwd") flags.cwd = rest[++i];
      else if (a.startsWith("--cwd=")) flags.cwd = a.slice(6);
      else if (a === "--model") { flags.model = rest[++i]; }
      else if (a.startsWith("--model=")) { flags.model = a.slice(8); }
      else passthrough.push(a);
    }
    if (flags.agent && !(["main", ...SPECIALISTS] as string[]).includes(flags.agent)) {
      console.error(`--agent must be one of: main, ${SPECIALISTS.join(", ")}`);
      process.exit(2);
    }
    cmdPi(flags, passthrough);
    return;
  }
  try {
    flags = parseFlags(rest);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  switch (command) {
    case "start":
      await cmdStart(flags);
      break;
    case "run":
      await cmdRun(flags.positional.join(" "), flags);
      break;
    case "plan":
      await cmdPlan(flags.positional.join(" "), flags);
      break;
    case "resume":
      await cmdResume(flags);
      break;
    case "status":
    case "review":
      printRecord(loadWorkflow());
      break;
    case "pr":
      await cmdPr(flags);
      break;
    case "agents":
      console.log(agentsSummary());
      break;
    case "skills":
      console.log(skillsSummary());
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "pi":
      // handled above (early return)
      cmdPi(flags, rest);
      break;
    case "auth":
      cmdAuth(rest);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(`\nhaqi: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
