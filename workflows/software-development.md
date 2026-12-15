# Software Development Workflow (enforced by src/workflow-controller.ts)

Task → Context inspection → Planning → [Optional plan approval] → Implementation → Relevant tests → Verification → [Conditional browser verification] → Report → Manual review (STOP) → [Optional PR only on explicit request]

States: idle → routing → investigating → planning → awaiting_plan_approval? → implementing → testing → verifying → browser_verification? → awaiting_manual_review → creating_pr? → completed. failed/cancelled reachable from active states. Illegal transitions throw.

Gates:
- Plan approval: default ON for Matt/Pstack, OFF for Karpathy (override: --approve-plan/--no-approve-plan).
- Verification: whitelist npm scripts (test/typecheck/lint/build/check) inspected from target package.json. Playwright/E2E scripts are blocked unless --allow-e2e.
- Browser verification: only when UI files/task keywords warrant it AND a browser tool (agent-browser CLI) is available; otherwise recorded as skipped with reason. Never Playwright E2E.
- Manual review: workflow always stops in awaiting_manual_review. No auto-merge/deploy.
- PR: only `haqi pr --yes` (sets prAuthorized) from awaiting_manual_review; checks git state, diff, branch, failing checks.
