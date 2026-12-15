import type { SpecialistId } from "./agents.js";

/** Structured routing decision (mirrors the task-routing skill's RoutingDecision). */
export interface RouteDecision {
  agent: SpecialistId;
  selectedSpecialist: SpecialistId;
  reason: string;
  scores: Record<SpecialistId, number>;
  explicit: boolean;
  ambiguous: boolean;
  classification: "trivial" | "normal" | "complex";
  complexity: "low" | "medium" | "high";
  risk: "low" | "medium" | "high";
  userConstraints: string[];
  expectedWorkflow: string;
  acceptanceCriteria: string;
  clarificationNeeded: boolean;
}

const KARPATHY_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(typo|one[- ]line|single line|tiny|(?<!non-)trivial|quick fix|small fix|minor)\b/i, 3, "small/trivial scope"],
  [/\b(icon|spacing|margin|padding|css|color|colour|label text|rename|wording)\b/i, 3, "cosmetic/small UI tweak"],
  [/\b(simple|minimi[sz]e|minimal|less ceremony|just)\b/i, 1, "minimal ceremony requested"],
  [/\b(button|text change|placeholder)\b/i, 2, "small UI modification"],
  [/\b(obvious( cause)?|localized|small utility|utility function|config(uration)? change)\b/i, 2, "localized/obvious cause"],
];

const PSTACK_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(large|big|multi[- ]stage|multi[- ]phase|end[- ]to[- ]end|autonomous|comprehensive)\b/i, 3, "large/multi-stage scope"],
  [/\b(architecture|redesign|migration|migrate|replatform|rewrite)\b/i, 3, "architecture/migration work"],
  [/\b(multiple components|across (the|multiple)|refactor (the )?whole|investigate (the )?whole|broad)\b/i, 2, "broad multi-component scope"],
  [/\b(complex (bug|investigation|issue)|root cause across|systematic)\b/i, 2, "complex investigation"],
  [/\b(playbook|lifecycle|swarm|arena)\b/i, 1, "explicit comprehensive workflow"],
  [/\b(spanning|full[- ]stack|frontend.*backend.*(infrastructure|infra)|multiple subsystems)\b/i, 2, "spans multiple subsystems"],
];

const MATT_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(feature|implement|backend|api|endpoint|database|db|data flow|business logic)\b/i, 2, "normal feature/backend work"],
  [/\b(tdd|test[- ]first|regression test|failing test)\b/i, 3, "TDD/regression-test focused"],
  [/\b(bug fix|fix the bug|fix bug|regression|non-trivial)\b/i, 2, "bug fix needing regression tests"],
  [/\b(refactor|restructure|extract)\b/i, 1, "behavior-constrained refactoring"],
  [/\b(add|build|create|develop)\b.*\b(endpoint|service|module|handler|route)\b/i, 2, "API/service implementation"],
];

const HIGH_RISK_RE = /\b(auth(entication)?|authori[sz]ation|payment|billing|security|encryption|permission|production|\bprod\b|data loss|drop table|delete.*(table|database)|secret|credential)/i;

const EXPECTED_WORKFLOW: Record<SpecialistId, string> = {
  karpathy: "surgical minimal implementation; narrowest relevant verification; stop at manual review",
  matt: "investigate → plan (approval gate) → TDD-oriented implementation → relevant checks → manual review",
  pstack: "investigate → plan (approval gate) → phased autonomous implementation in verifiable units → broader verification → manual review",
};

const ACCEPTANCE: Record<SpecialistId, string> = {
  karpathy: "change works and the narrowest relevant check passes",
  matt: "acceptance criteria met; relevant tests/checks green, failures reported",
  pstack: "each phase verifiable; relevant checks green; blast radius assessed; failures reported",
};

function detectConstraints(task: string): { constraints: string[]; explicitInText?: SpecialistId } {
  const constraints: string[] = [];
  let explicitInText: SpecialistId | undefined;
  const m = task.match(/\buse\s+(karpathy|matt(\s+pocock)?|pstack)\b/i);
  if (m) {
    explicitInText = m[1].toLowerCase().startsWith("matt") ? "matt" : (m[1].toLowerCase() as SpecialistId);
    constraints.push(`explicit:${explicitInText}`);
  }
  if (/\b(keep it minimal|minimal implementation|minimal ceremony)\b/i.test(task)) constraints.push("minimal");
  if (/\b(investigat\w*( only)?|just investigate)\b/i.test(task) && /\b(don'?t|do not|without) (implement|code)\b/i.test(task)) constraints.push("investigate-only");
  else if (/\bjust investigate\b/i.test(task)) constraints.push("investigate-only");
  if (/\bplan (this )?(but )?(don'?t|do not) code\b/i.test(task) || /\bplan[- ]only\b/i.test(task)) constraints.push("plan-only");
  return { constraints, explicitInText };
}

/**
 * Deterministic routing policy (src/router.ts) — the code form of skills/main/task-routing.
 * Prefers the simplest appropriate specialist; explicit instructions (flag or "use X" in the
 * task text) always win. Language alone never decides. Ties/insufficient info -> matt
 * (conservative) + clarificationNeeded. High behavioral risk escalates karpathy -> matt
 * unless the user explicitly named the specialist.
 */
export function classifyTask(task: string, explicitAgent?: SpecialistId): RouteDecision {
  const scores: Record<SpecialistId, number> = { karpathy: 0, matt: 0, pstack: 0 };
  const hits: Record<SpecialistId, string[]> = { karpathy: [], matt: [], pstack: [] };
  const apply = (table: Array<[RegExp, number, string]>, agent: SpecialistId) => {
    for (const [re, w, label] of table) {
      if (re.test(task)) {
        scores[agent] += w;
        hits[agent].push(label);
      }
    }
  };
  apply(KARPATHY_SIGNALS, "karpathy");
  apply(MATT_SIGNALS, "matt");
  apply(PSTACK_SIGNALS, "pstack");

  if (task.length > 400) {
    scores.pstack += 1;
    hits.pstack.push("detailed/multi-part request");
  }

  const { constraints, explicitInText } = detectConstraints(task);
  const explicit = explicitAgent ?? explicitInText;
  const risk: RouteDecision["risk"] = HIGH_RISK_RE.test(task) ? "high" : scores.pstack >= 3 ? "medium" : "low";
  const noSignals = scores.karpathy === 0 && scores.matt === 0 && scores.pstack === 0;

  let agent: SpecialistId;
  let reason: string;
  let ambiguous = false;

  if (explicit) {
    agent = explicit;
    if (!constraints.includes(`explicit:${explicit}`)) constraints.push(`explicit:${explicit}`);
    reason = `explicit user instruction: ${explicit} (scores: ${fmt(scores)})`;
  } else {
    const ranked = (Object.entries(scores) as Array<[SpecialistId, number]>).sort((a, b) => b[1] - a[1]);
    const [top, second] = ranked;
    ambiguous = top[1] === second[1] && top[1] > 0;
    if (noSignals) agent = "matt";
    else if (ambiguous) agent = "matt";
    else if (top[0] === "karpathy" && scores.pstack >= 3) agent = "pstack";
    else agent = top[0];

    // Cautious routing: high behavioral risk is never minimal-ceremony work.
    if (agent === "karpathy" && risk === "high") {
      agent = "matt";
      reason = `high-risk task (auth/security/data/payment/production signals) routed cautiously to matt instead of karpathy (scores: ${fmt(scores)})`;
    } else {
      const why = hits[agent].join(", ");
      reason =
        noSignals
          ? `insufficient information to classify; conservative default to matt for normal engineering work (scores: ${fmt(scores)})`
          : `routed to ${agent}: ${why || "highest signal"} (scores: ${fmt(scores)}${ambiguous ? ", ambiguous -> safe middle (matt)" : ""})`;
    }
  }

  const classification: RouteDecision["classification"] = agent === "karpathy" ? "trivial" : agent === "pstack" ? "complex" : "normal";
  const complexity: RouteDecision["complexity"] = agent === "pstack" ? "high" : agent === "matt" ? "medium" : "low";

  return {
    agent,
    selectedSpecialist: agent,
    reason,
    scores,
    explicit: Boolean(explicit),
    ambiguous,
    classification,
    complexity,
    risk,
    userConstraints: constraints,
    expectedWorkflow: EXPECTED_WORKFLOW[agent],
    acceptanceCriteria: ACCEPTANCE[agent],
    clarificationNeeded: ambiguous || noSignals,
  };
}

function fmt(s: Record<SpecialistId, number>): string {
  return `karpathy=${s.karpathy}, matt=${s.matt}, pstack=${s.pstack}`;
}
