# Software Development Workflow (enforced by src/workflow-controller.ts)

Task → Context inspection → Planning → [Optional plan approval] → Implementation → Relevant tests → Verification → [Conditional browser verification] → Report → Manual review (STOP) → [Optional PR only on explicit request]

States: idle → routing → investigating → planning → awaiting_plan_approval? → implementing → testing → verifying → browser_verification? → awaiting_manual_review → creating_pr? → completed. failed/cancelled reachable from active states. Illegal transitions throw.

Gates:
- Plan approval: default ON for Matt/Pstack, OFF for Karpathy — the Karpathy default is intentional per the original spec for small/low-risk work. `--no-approve-plan` on `run` opts out of the gate. Approving a paused plan happens only via `resume --approve-plan`: `--approve-plan` is only effective on `resume` (to approve the paused plan), not on `run` as a way to pre-approve a plan that does not exist yet.
- Verification: whitelist npm scripts (test/typecheck/lint/build/check) inspected from target package.json. Playwright/E2E-type scripts (name or body matching playwright/e2e/cypress/testcafe/wdio) are blocked and recorded skipped by default; `--allow-e2e` explicitly also runs those blocked-named/body E2E scripts. `verificationStatus` is `passed` only when ≥1 check actually passed; a run with no passed check (all skipped/blocked, or none discovered) is `not_verified`, never `passed`.
- Browser verification: only when UI files/task keywords warrant it AND a browser tool (agent-browser CLI) is available; otherwise recorded as skipped with reason. Never Playwright E2E.
- Manual review: workflow always stops in awaiting_manual_review. No auto-merge/deploy.
- PR: only `haqi pr --yes` (sets prAuthorized) from awaiting_manual_review; checks git state, diff, branch, failing checks.
