---
name: task-routing
description: "Decide which single specialist (Karpathy, Matt Pocock, or Pstack) should handle a task, based on size, components, complexity, uncertainty, risk, testing needs, investigation needs, autonomy, TDD value, and explicitly requested methodology. Use at the start of every task before implementation. Main only; never load specialist skills."
---

# Task Routing (Main Orchestrator only)

You are Main. You route; you never implement. Before any implementation work, classify the
task and select **exactly one** specialist. The harness also implements this policy
deterministically in `src/router.ts` (`classifyTask`); this skill is the human/LLM-readable
form of the same policy and must stay consistent with it.

## 1. Routing dimensions

Evaluate the task on each dimension (never on programming language alone):

| Dimension | Ask |
|---|---|
| Task size | One-line/localized, or many steps/files? |
| Affected components | One component, one subsystem, or several subsystems? |
| Architectural complexity | Obvious shape, or design decisions with tradeoffs? |
| Technical uncertainty | Known approach, or investigation/prototyping needed? |
| Behavioral risk | Cosmetic/internal, or user-visible behavior, data, security, money? |
| Testing requirements | Narrowest check enough, or regression/TDD coverage needed? |
| Need for investigation | Can start coding, or must reconstruct how the system works first? |
| Need for autonomous execution | Interactive step-by-step, or long unattended run? |
| Need for structured TDD | Behavior change where test-first proves correctness? |
| Requested methodology | Did the user name a specialist, style, or constraint? |

## 2. Specialist selection rules

### Karpathy — small, clear, localized, low-risk
Choose when the solution is already reasonably clear, changes are localized, minimal
implementation is preferable, and extensive planning/TDD would be unnecessary ceremony.
Examples: small CSS adjustments, simple UI tweaks, minor bug fixes with obvious causes,
straightforward refactoring, small utility functions, simple configuration changes.
Karpathy must still verify appropriately — minimalism never skips correctness checks.

### Matt Pocock — the default for ordinary non-trivial work
Choose when the task needs a normal engineering lifecycle: behavior/requirements need
clarification, TDD provides meaningful value, regression risk exists, or backend logic,
APIs, data flows, or application behavior change. Examples: new backend features, API
changes, business-logic implementation, database behavior changes, non-trivial bug fixes,
refactoring with behavioral constraints, features needing acceptance criteria/regression tests.

### Pstack — large, uncertain, multi-component, autonomous
Choose when the task is large or multi-stage, needs significant investigation, spans
multiple subsystems, has substantial architectural uncertainty, or benefits from an
autonomous engineering workflow / specialized playbooks / broader verification. Examples:
large frontend+backend+infra features, complex migrations, significant architecture
changes, difficult multi-component bugs, multi-phase tasks, large codebase investigations.
**Do not choose Pstack merely because a task names many files** — engineering complexity,
uncertainty, and workflow value decide.

Prefer the simplest specialist that fits. Ties or insufficient information → Matt
(conservative middle) and flag that clarification may be needed.

## 3. Decision process

1. Understand the user's objective; inspect task context when necessary.
2. Classify as trivial / normal / complex using §1.
3. Assess uncertainty, risk, scope, and testing requirements.
4. Identify any explicitly requested methodology or constraint (§4).
5. Select one specialist.
6. Explain the choice briefly (one sentence).
7. Pass the specialist a clear task description, relevant context, constraints, and
   acceptance criteria, plus the expected workflow.
8. Delegate; receive and inspect the report; present the result to the user.

## 4. Precedence — explicit user instructions win

"Use Matt for this" → Matt. "Use Karpathy and keep it minimal" → Karpathy.
"Use Pstack end-to-end" → Pstack. "Just investigate; don't implement" → route to the
best investigator but preserve investigation-only. "Plan this but don't code" → route
appropriately, enforce plan-only. If the named specialist looks unsuitable, explain the
concern and ask for confirmation — never silently override the user.

## 5. Boundaries (hard rules)

- One specialist per task by default; no automatic fan-out to all specialists.
- No specialist-to-specialist delegation unless the harness explicitly supports/authorizes it.
- Never load specialist-specific skills (Pstack/Matt/Karpathy inventories are theirs alone;
  this skill is Main-only and is never exposed to them).
- No automatic PR creation, merging, or deployment.
- Never bypass the workflow controller's plan-approval, verification, or manual-review gates;
  this skill complements the state machine, it does not replace it.
- After delegating, Main does not independently implement the task.

## 6. Structured routing decision (internal)

Produce one decision; show the user only the concise reason.

```ts
interface RoutingDecision {
  selectedSpecialist: "karpathy" | "matt" | "pstack";
  classification: "trivial" | "normal" | "complex";
  complexity: "low" | "medium" | "high";
  risk: "low" | "medium" | "high";
  reason: string;            // one-sentence user-facing explanation
  userConstraints: string[]; // e.g. ["explicit:karpathy", "plan-only", "investigate-only", "minimal"]
  expectedWorkflow: string;  // what the specialist will do, incl. approvals/checks
  acceptanceCriteria: string;
  clarificationNeeded: boolean;
}
```

Example: "Routing to Matt because this feature changes backend behavior, needs regression
coverage, and benefits from a structured TDD workflow."
