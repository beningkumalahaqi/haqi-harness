# Haqi Harness (this repo)

Project-local Pi coding-agent orchestrator. Main routes to exactly one specialist
(Pstack / Matt / Karpathy); each specialist has its own prompt, skills, session and
workflow gates. Nothing here reads or writes global Pi config (`~/.pi/agent`).

- Build: `npm run build` · Tests: `npm test` · CLI: `node dist/cli.js <cmd>` (or `npm link` for `haqi`)
- SDK runs: isolated agent dir `.pi-agent/` + custom ResourceLoader (see src/runtime/).
- Workflow gates live in code (src/workflow-controller.ts), not just prompts.
- Vendored upstream sources in `vendor/` (gitignored); adapted skills in `skills/`.
- Never commit `.env`, `.pi-agent/auth.json`, `state/`, or `logs/`.
