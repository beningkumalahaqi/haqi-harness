# Haqi Harness (this repo)

Project-local Pi coding-agent orchestrator. Main routes to exactly one specialist
(Pstack / Matt / Karpathy); each specialist has its own prompt, skills, session and
workflow gates. SDK runs never load global Pi config/resources (`~/.pi/agent`);
implement-phase bash/read are prompt+guard-scoped, not sandboxed.

- Build: `npm run build` · Tests: `npm test` (131 node:test tests passing, 0 skipped; 131 total) · CLI: `node dist/cli.js <cmd>` (or `npm link` for `haqi`)
- Test isolation: set `HAQI_HOME` to a temp dir before importing/running — it relocates mutable state/logs/`.pi-agent` only (evaluated once at module load); skills/agents/workflows still load from the harness root. Every test file does this via dynamic `dist/` imports after setting `process.env.HAQI_HOME` (never static dist imports).
- TypeScript is strict with `noUnusedLocals`/`noUnusedParameters` enabled: prefix API-required unused params with `_` instead of leaving them unused.
- SDK runs: isolated agent dir `.pi-agent/` + custom ResourceLoader (see src/runtime/).
- Workflow gates live in code (src/workflow-controller.ts), not just prompts.
- Vendored upstream sources in `vendor/` (gitignored); adapted skills in `skills/`.
- Never commit `.env`, `.pi-agent/auth.json`, `state/`, or `logs/`.
