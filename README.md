# Haqi Harness

A personal, project-local Pi coding-agent orchestrator. **Main** routes each task to
exactly one specialist — **Pstack** (autonomous/large), **Matt** (TDD/normal engineering),
or **Karpathy** (minimal/small) — and a TypeScript workflow controller enforces the gates
(plan approval → implementation → verification → conditional browser check → manual review → optional PR).
Pi (`@earendil-works/pi-coding-agent` SDK) is the runtime; the harness adds orchestration,
resource isolation, and workflow enforcement only.

## Quick start

Requires Node >=22.19.0 (the Pi SDK floor; `.nvmrc` selects Node 22 via `nvm use`). `.npmrc` sets
`engine-strict=true`, so installs fail hard on older Node instead of warning. After `npm run build`,
`dist/cli.js` is executable (postbuild chmod), so `./dist/cli.js …` works directly — `node dist/cli.js …` also works.

```bash
cd haqi-harness
npm install
npm run build

# Authenticate the ISOLATED runtime (writes only .pi-agent/auth.json) — one of:
node dist/cli.js auth login                 # interactive provider login, local only
ANTHROPIC_API_KEY=... node dist/cli.js run "..."   # or any provider key via env

node dist/cli.js doctor
node dist/cli.js agents
node dist/cli.js run "Implement backend API endpoint for invoices"     # Matt; pauses for plan approval
node dist/cli.js resume --approve-plan                                 # implement → verify → manual review
node dist/cli.js review
node dist/cli.js pr --yes                                              # explicit; preview first with `haqi pr`
```

Offline deterministic smoke (no model call): add `--mock` (or `HAQI_MOCK=1` / `HAQI_RUNTIME=mock`) to `run`/`plan`.
Optional shortcut: `npm link` puts `haqi` on PATH (or `alias haqi='/path/to/haqi-harness/dist/cli.js'` in your own shell session).

## Isolation strategy (verified against docs.pi.dev + Pi SDK 1.10.x / PATH pi 1.6.0)

`.pi/` alone is **not** isolation: Pi also loads `~/.pi/agent` skills/extensions/SYSTEM/AGENTS
and merges user+project settings. The harness therefore never uses default discovery:

| Layer | Mechanism |
|---|---|
| Agent dir | SDK `agentDir` / `PI_CODING_AGENT_DIR` = `<harness>/.pi-agent/` (auth, models, sessions live here; under `$HAQI_HOME` if that is set) |
| Settings | `SettingsManager.inMemory(...)` — global settings never read (SDK runs) |
| Skills | Custom `ResourceLoader` returns **only** the routed agent's skills from `skills/<agent>/` (Main: only its exclusive `task-routing` skill) |
| Extensions/prompts/themes | Always empty in SDK runs; `--no-extensions --no-skills --no-prompt-templates --no-themes` + explicit `--skill` in `haqi pi` mode |
| Context files | Target project's `AGENTS.override.md`/`AGENTS.md`/`CLAUDE.md` loaded explicitly (nearest-first, ≤3 files, bounded size; walk stops at the git root and never ascends into/above `$HOME` or the isolated agent dir); global agent-dir context never loaded; `--no-context-files` in subprocess mode |
| Credentials | Local `.pi-agent/auth.json` (via `haqi auth`) or provider env keys passed to `ModelRuntime.setRuntimeApiKey` at runtime. Secrets are never copied from `~/.pi/agent` and never committed (`.pi-agent/` gitignored) |
| Sessions/logs/state | `<harness>/.pi-agent/sessions/`, `logs/*.jsonl`, `state/workflow.json` — inside this directory by default; `HAQI_HOME` (set before startup) relocates only state/logs/`.pi-agent`, while skills/agents/workflows stay under the harness root |

Limitation: custom providers defined only in global `~/.pi/agent/models.json` are unavailable
until re-created locally (`.pi-agent/models.json`) or via env keys — deliberate, since importing
global config would break isolation.

## Agents & skills

48 skills total — Main 1 (`task-routing`), Pstack 35, Matt 11, Karpathy 1 — as reported by
`haqi doctor` / `haqi agents` / `haqi skills`.

| Agent | Role | Skills (local copies; upstream vendored in `vendor/`, gitignored) |
|---|---|---|
| Main | Router/orchestrator; never implements; loads only its routing skill | 1 harness-owned — `task-routing` (`skills/main/task-routing/SKILL.md`), see § Routing |
| Pstack | Large/multi-stage/autonomous work | 35 selected of 53 upstream (`poteto-mode`, `figure-it-out`, `architect`, `arena`, `swarm`, `blast-radius`, `how`, `why`, `recall`, `interrogate`, `teach`, `tdd`, `no-comments`, `typescript-best-practices`, `show-me-your-work`, verification skills, `unslop`, `technical-writing`, + 16 principles) — https://github.com/painhardcore/pstack |
| Matt | Normal features, TDD, backend/API/DB | 11 from `skills/engineering` (`ask-matt`, `tdd`, `code-review`, `diagnosing-bugs`, `domain-modeling`, `codebase-design`, `improve-codebase-architecture`, `implement`, `research`, `grill-with-docs`, `prototype`) — https://github.com/mattpocock/skills |
| Karpathy | Small/low-risk/minimal changes | 1 (`karpathy-guidelines`: Think Before Coding, Simplicity First, Surgical Changes, Goal-Driven Execution) — https://github.com/multica-ai/andrej-karpathy-skills (community adaptation, not by Karpathy; no LICENSE file upstream, MIT in skill frontmatter) |

Excluded deliberately: pstack personality/video skills (`bro`, `ketchup*`), niche (`statechart`,
`benchmark-checklist`, `correct`, `sharpen`, `in-your-own-words`, formal-verification pair,
`principle-never-block-on-the-human` — conflicts with approval gates, remaining principles);
Matt `setup-matt-pocock-skills` (would modify global config), `triage`/`wayfinder`/`to-spec`/
`to-tickets`/`wizard`/`retro`/`pr`/`implement-spec`/`misc`/`in-progress`/`deprecated`/`productivity/*`.

## Routing policy

Main applies its exclusive **`task-routing`** skill (`skills/main/task-routing/SKILL.md`):
dimensions = size, affected components, architectural complexity, technical uncertainty,
behavioral risk, testing requirements, investigation/autonomy/TDD needs, requested
methodology. The same policy is implemented deterministically in `src/router.ts`
(`classifyTask` → structured `RouteDecision`: selectedSpecialist, classification,
complexity, risk, reason, userConstraints, expectedWorkflow, acceptanceCriteria,
clarificationNeeded) — routing never relies on an unconstrained LLM prompt alone.
Explicit instructions (`--agent` flag or "use Matt/Pstack/Karpathy…" in the task) always
win. Karpathy ← trivial/cosmetic/minimal/low-risk · Matt ← backend/API/DB/TDD/regression
(default for ordinary work) · Pstack ← large/multi-component/architecture/autonomous.
No signals/ties → Matt (conservative) + `clarificationNeeded`; high-risk tasks (auth,
payments, security, production data) are escalated away from Karpathy unless explicitly
requested. Language alone never decides. One specialist per task; the skill complements —
never bypasses — the workflow controller's approval/verification/manual-review gates.

## Workflow state machine

`idle → routing → investigating → planning → awaiting_plan_approval? → implementing → testing →
verifying → browser_verification? → awaiting_manual_review (STOP) → creating_pr? → completed`
(+ `failed`/`cancelled`). Illegal transitions throw in code. The chain above is the canonical
path; `src/workflow-state.ts` also permits legal shortcuts (e.g. plan-only
`planning → awaiting_manual_review`, `testing → browser_verification/awaiting_manual_review`,
`awaiting_manual_review → completed`), and `failed` is not reachable from
`idle`/`awaiting_manual_review`/`completed`. Defaults: plan approval ON for
Matt/Pstack, OFF for Karpathy — the Karpathy default is intentional per the original spec for
small/low-risk work, not a bug. `run --no-approve-plan` opts out of the gate; `run --approve-plan`
*forces* the gate on (it pauses for approval, even for Karpathy) but does **not** pre-approve a
plan that does not exist yet — approval is granted only via `resume --approve-plan` once a plan
has been produced and paused. TDD expected for Matt/Pstack behavior changes; browser verification only
when UI change is warranted and a browser tool exists; PR only via `haqi pr --yes`. State persists
in `state/workflow.json` for `resume`. State writes are serialized across processes by an exclusive
lockfile (`state/workflow.lock`: 5s acquisition timeout, locks older than 30s are broken as stale)
around the atomic rename, and `rev` increments on every save. Reported `changedFiles` exclude the
routing-time **baseline** — files already dirty before the workflow implemented anything
(`changedFilesBaseline`) — so pre-existing dirt is never attributed to the specialist.
Verification runs whitelisted target scripts (`test/typecheck/lint/build/check` from target
`package.json`). Playwright/E2E-type scripts (name or body matching
puppeteer/selenium/webdriverio/wdio/detox/maestro/protractor/testcafe/cypress/playwright/end-to-end/e2e)
are blocked and recorded skipped by default — including whitelisted scripts blocked via their
pre/post lifecycle scripts or via transitive `npm run` references to a blocked script;
`--allow-e2e` explicitly also runs those blocked-named/body E2E scripts. `verificationStatus` is
`passed` only when ≥1 check actually passed and none failed (`failed` dominates a mixed result) —
a run with no passed check (all skipped/blocked, or none discovered) is `not_verified`,
never `passed`. Browser check uses the `agent-browser` CLI if present (`HAQI_BROWSER_URL` for dev
server, optional `HAQI_BROWSER_CMD` override) and reports `skipped` honestly when no tool/URL is
available; an invalid URL or a failing browser open/snapshot is recorded `failed`, not `skipped`.

## CLI

`start` (interactive) · `run "<task>"` · `plan "<task>"` · `resume [--approve-plan] [--reverify]` · `status` ·
`review` · `pr [--yes|-y|--dry-run]` · `agents` · `skills` ·
`pi --agent=main|pstack|matt|karpathy` (isolated pi subprocess) · `auth [args…]` · `doctor` ·
`help`/`--help`/`-h` · `--version`/`-v`. Flags: `--agent <id>` · `--cwd <dir>` · `--model provider/id` · `--mock` ·
`--approve-plan` (on `run`: forces the approval gate on, without pre-approving; on `resume`: approves the paused plan) / `--no-approve-plan` ·
`--browser`/`--no-browser` · `--allow-e2e` (explicit opt-in; never needed for normal runs) ·
`--force` (for `run`: archives any non-terminal active workflow to `state/workflow-<id>.archived.json` so a fresh run can start) ·
`--reverify` (for `resume`: re-runs verification — and the browser check, when warranted — in place at the manual-review gate) ·
`--yes`/`-y` and `--dry-run` (for `pr`). Env: `HAQI_MODEL`, `HAQI_THINKING`, `HAQI_MOCK=1`,
`HAQI_RUNTIME=mock`, `HAQI_QUIET=1`, `HAQI_HOME` (relocates state/logs/`.pi-agent` only),
`HAQI_PROMPT_TIMEOUT_MS` (per-prompt timeout; default `600000`ms, `0` disables it, invalid values fall back to the default), `HAQI_PR_BASE` (PR target branch, default `main`), `HAQI_API_KEY`
(only applied when a provider is explicitly requested via `--model`/`HAQI_MODEL`, never for
`openai-codex`), `PI_OFFLINE` (set to `1` by `haqi pi` unless already set), `HAQI_BROWSER_URL`
(and optional `HAQI_BROWSER_CMD`), plus provider API keys. A repo `.env` loaded by the harness
cannot set `HAQI_HOME` or `HAQI_BROWSER_CMD` — both must come from the real environment, never
`.env` (other allowlisted `HAQI_*`/provider keys may load from `.env`).
Exit codes: `0` on success — including pausing at plan approval/manual review and `pr --dry-run`
(blockers are still printed); `1` on a runtime error, or when `run`/`resume` ends at manual review
with failed verification (any failed check, or a failed browser verification); `2` on usage errors
(unknown command/flag, missing flag value). The `pi`/`auth` subprocess mirrors pi's exit: `127` if
`pi` is not on PATH, `128+n` if killed by signal `n`.
Target project defaults to the cwd you invoke from (`--cwd` to override).

## Development

```bash
npm run build   # tsc → dist/
npm test        # node:test (97 passing, 1 skipped) — routing, transitions, plan-approval pause/resume, persistence,
                # lockfile/baseline, skill isolation (incl. no ~/.pi/agent leakage), verification E2E blocking,
                # conditional browser, PR authorization/HEAD-pin guards, guarded-tool containment,
                # logger redaction, .env denylist; mock runner, no paid model calls
```

## Known limitations

- TDD/browser/PR steps inside the LLM run rely on specialist prompts + controller gates around them; the controller enforces *when* phases run and checks results, not LLM internals.
- Browser verification needs `agent-browser` (or `$HAQI_BROWSER_CMD`, a bare command name or executable path) on PATH + `HAQI_BROWSER_URL` (or `index.html`); missing tool/URL is recorded `skipped` with reason — never faked — while an invalid URL or failed open/snapshot is recorded `failed`.
- Real model runs need local auth (`haqi auth login`) or a provider env key; global Pi credentials are intentionally not reused.
- Single active workflow at a time (`state/workflow.json`); no web dashboard, no database.
