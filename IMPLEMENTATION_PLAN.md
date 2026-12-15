# Haqi Harness — Implementation Plan

## Isolation (verified against docs.pi.dev + installed Pi 1.6.0)
- `.pi/` alone is NOT isolation: Pi also loads `~/.pi/agent` (skills, extensions,
  SYSTEM.md, AGENTS.md) and merges project+user settings.
- Strongest supported mechanism: SDK `createAgentSession` with
  - `agentDir` = `<harness>/.pi-agent/` (local; sessions/settings/auth live here)
  - Custom `ResourceLoader` (SDK "full control" pattern): extensions/prompts/themes
    always empty; skills = only the routed agent's selected skills parsed from
    `<harness>/skills/<agent>/`; system prompt = agent prompt + target context files
    loaded explicitly and bounded.
  - `SettingsManager.inMemory(...)` — global settings never read.
  - `ModelRuntime.create({authPath: <local>/auth.json, modelsPath: <local>/models.json})`
    + provider API keys passed from env at runtime. Secrets are never copied into the
    project; `haqi auth` runs `pi auth` against the local agent dir interactively.
- CLI subprocess mode (`haqi pi`) sets `PI_CODING_AGENT_DIR=<harness>/.pi-agent`,
  `--no-context-files`, explicit `--skill` paths for the chosen agent only,
  `--no-extensions` unless the agent has local extensions.

## Build order
1. Vendor shallow clones (done) -> select & copy skills per agent.
2. package.json + install `@earendil-works/pi-coding-agent`; inspect exported types.
3. Core modules: paths, agents registry, resource-loader, router, workflow-state,
   workflow-controller, approvals, verification, browser, pr, pi-runtime (SDK + mock).
4. CLI: start/run/plan/resume/status/review/pr/agents/skills/pi/doctor/auth.
5. Agent prompts (agents/*.md), workflows/software-development.md, .pi/ local config,
   .pi-agent/settings.json, README, AGENTS.md, .env.example, .gitignore.
6. Unit tests (node:test): routing (3 classes + override), transition legality,
   plan-approval pause, persistence/resume, skill isolation, verification selection
   (no playwright/e2e), PR gate, browser conditionality, mock end-to-end run.
7. Build, run tests, smoke-test CLI (`agents`, `status`, mock `run`).
