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
  [/\b(?:typo\w*|one[- ]line|single\s+line\w*|tiny|(?<!non-)trivial\w*|quick\s+fix\w*|small\s+fix\w*|minor\w*)\b/i, 3, "small/trivial scope"],
  [/\b(?:icon\w*|spacing|margin\w*|padding|css|color\w*|colour\w*|label\s+text\w*|wording)\b/i, 3, "cosmetic/small UI tweak"],
  // Bare "rename" is not a cosmetic signal; only a rename of label/text/button/file/docs is.
  [/\brename\w*\b.{0,40}?\b(?:label|text|button|file|docs?|documentation)\b/i, 3, "rename of label/text/button/file"],
  [/\b(?:simpl\w*|minimi[sz]\w*|minimal\w*|less\s+ceremony|just)\b/i, 1, "minimal ceremony requested"],
  [/\b(?:button\w*|text\s+chang\w*|placeholder\w*)\b/i, 2, "small UI modification"],
  [/\b(?:obvious(?:\s+cause)?|locali[sz]\w*|small\s+utility|utility\s+function\w*|config\w*\s+chang\w*)\b/i, 2, "localized/obvious cause"],
];

const PSTACK_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(?:larg\w*|big\w*|multi[- ]stage|multi[- ]phase|end[- ]to[- ]end|autonomous\w*|comprehensive\w*)\b/i, 3, "large/multi-stage scope"],
  [/\b(?:architect\w*|redesign\w*|migrat\w*|replatform\w*|rewrit\w*)\b/i, 3, "architecture/migration work"],
  [/\b(?:multiple\s+components?|across\s+(?:the|multiple|all)|refactor\w*\s+(?:the\s+)?whole|investigat\w*\s+(?:the\s+)?whole|entire|whole|broad\w*)\b/i, 2, "broad multi-component scope"],
  [/(?:\bcomplex\s+(?:bug\w*|investigat\w*|issue\w*)\b|\broot\s+cause\s+across\b|\bsystematic\w*\b)/i, 2, "complex investigation"],
  [/\b(?:playbook\w*|lifecycle|swarm\w*|arena)\b/i, 1, "explicit comprehensive workflow"],
  [/\b(?:spann\w*|full[- ]stack\w*|frontend.*backend.*infra\w*|multiple\s+subsystems?)\b/i, 2, "spans multiple subsystems"],
];

const MATT_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(?:feature\w*|implement\w*|backend\w*|apis?\b|endpoint\w*|database\w*|db|data\s+flow\w*|business\s+logic\w*)\b/i, 2, "normal feature/backend work"],
  [/(?:\btdd\b|\btest\w*[- ](?:driven|first)\b|\btests?\s+first\b|\bregression\s+tests?\b|\bfailing\s+tests?\b)/i, 3, "TDD/regression-test focused"],
  [/\b(?:bug\s+fix\w*|fix\s+the\s+bug\w*|fix\s+bug\w*|regression\w*|non[- ]trivial\w*)\b/i, 2, "bug fix needing regression tests"],
  [/\b(?:refactor\w*|restructur\w*|extract\w*)\b/i, 1, "behavior-constrained refactoring"],
  [/\b(?:add\w*|build\w*|creat\w*|develop\w*).*\b(?:endpoint\w*|service\w*|module\w*|handler\w*|route\w*)\b/i, 2, "API/service implementation"],
];

// Bounded "auth": "authentication"/"authorization"/bare "auth", but not "author".
const HIGH_RISK_RE = /\b(?:auth(?:entication|orization|orisation)?|oauth\w*|password\w*|token\w*|login\w*|payment\w*|billing|security|encrypt\w*|permission\w*|production|prod|secret\w*|credential\w*)\b|\bdata\s+loss\b|\b(?:drop\w*|truncat\w*|delet\w*)\b.{0,40}?\b(?:tables?|databases?|datasets?)\b/i;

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

/** Curly quotes/apostrophes and unicode dashes -> ASCII; all whitespace -> single space. */
function normalizeTask(task: string): string {
  return task
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u00AB\u00BB]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function detectConstraints(input: string): { constraints: string[]; explicitInText?: SpecialistId } {
  const task = normalizeTask(input);
  const constraints: string[] = [];
  let explicitInText: SpecialistId | undefined;

  // Explicit specialist mentions: use/using, route to, assign (to), let/have <specialist> handle.
  // A mention preceded (within ~30 chars, since the previous mention) by a negation is ignored.
  const explicitRe = /\b(?:use|using)\s+(karpathy|matt(?:\s+pocock)?|pstack)\b|\broute\w*\s+(?:(?:this\s+task|this|it|the\s+task)\s+)?to\s+(karpathy|matt(?:\s+pocock)?|pstack)\b|\bassign\w*\s+(?:(?:this\s+task|this|it)\s+)?(?:to\s+)?(karpathy|matt(?:\s+pocock)?|pstack)\b|\b(?:let|have)\s+(karpathy|matt(?:\s+pocock)?|pstack)\s+handle\b/gi;
  const negRe = /\b(?:never|don'?t|do\s+not|not|without|whether)\b/gi;
  let prevEnd = 0;
  for (const match of task.matchAll(explicitRe)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    const idx = match.index ?? 0;
    if (raw) {
      const windowStart = Math.max(prevEnd, idx - 30);
      const windowText = task.slice(windowStart, idx);
      negRe.lastIndex = 0;
      let negated = false;
      let negMatch: RegExpExecArray | null;
      while ((negMatch = negRe.exec(windowText)) !== null) {
        const afterNeg = windowText.slice(negMatch.index + negMatch[0].length);
        if (/[.!?;:]/.test(afterNeg)) continue; // sentence ended after the negation: it no longer applies
        negated = true;
        break;
      }
      if (!negated) {
        explicitInText = raw.toLowerCase().startsWith("matt") ? "matt" : (raw.toLowerCase() as SpecialistId);
        constraints.push(`explicit:${explicitInText}`);
        break; // exactly one explicit constraint from the text
      }
    }
    prevEnd = idx + match[0].length;
  }

  if (/\b(?:keep\s+it\s+minimal\w*|minimal\s+implementation\w*|minimal\s+ceremony)\b/i.test(task)) constraints.push("minimal");

  // Restriction phrases allowing intervening words: "don't actually write code", "without implementing", ...
  const restriction = /\b(?:don'?t|do\s+not|never|without)(?:\s+\w+){0,3}?\s+(?:implement\w*|write\s+code|code)\b/i;
  const hasInvestigate = /\binvestigat\w*\b/i.test(task);
  if ((hasInvestigate && restriction.test(task)) || /\bjust\s+investigat\w*\b/i.test(task) || /\binvestigat\w*\s+only\b/i.test(task)) {
    constraints.push("investigate-only");
  }
  if (
    /\bplan[- ]only\b/i.test(task) ||
    /\bplan\w*\b.{0,60}?\b(?:don'?t|do\s+not|never|without)(?:\s+\w+){0,3}?\s+(?:implement\w*|write\s+code|code)\b/i.test(task)
  ) {
    constraints.push("plan-only");
  }
  return { constraints, explicitInText };
}

/**
 * Deterministic routing policy (src/router.ts) — the code form of skills/main/task-routing.
 * Prefers the simplest appropriate specialist; explicit instructions (flag or "use X" in the
 * task text, unless negated) always win. Language alone never decides. The winner must be
 * strictly top (ties/insufficient signal -> matt conservative + clarificationNeeded).
 * High behavioral risk escalates karpathy -> matt unless the user explicitly named the specialist.
 * Classification/complexity/risk are derived from the task signals, not from the chosen agent.
 */
export function classifyTask(task: string, explicitAgent?: SpecialistId): RouteDecision {
  const text = normalizeTask(task);
  const scores: Record<SpecialistId, number> = { karpathy: 0, matt: 0, pstack: 0 };
  const hits: Record<SpecialistId, string[]> = { karpathy: [], matt: [], pstack: [] };
  const apply = (table: Array<[RegExp, number, string]>, agent: SpecialistId) => {
    for (const [re, w, label] of table) {
      if (re.test(text)) {
        scores[agent] += w;
        hits[agent].push(label);
      }
    }
  };
  apply(KARPATHY_SIGNALS, "karpathy");
  apply(MATT_SIGNALS, "matt");
  apply(PSTACK_SIGNALS, "pstack");

  const baseTotal = scores.karpathy + scores.matt + scores.pstack;
  // Length is only a weak tie-breaker signal; it must never be the sole signal (see insufficient below).
  if (text.length > 400) {
    scores.pstack += 1;
    hits.pstack.push("detailed/multi-part request");
  }

  const { constraints, explicitInText } = detectConstraints(text);
  let explicit: SpecialistId | undefined;
  if (explicitAgent) {
    // The --agent flag wins over any text mention; emit exactly one explicit constraint.
    explicit = explicitAgent;
    for (let i = constraints.length - 1; i >= 0; i--) {
      if (constraints[i].startsWith("explicit:")) constraints.splice(i, 1);
    }
    constraints.unshift(`explicit:${explicit}`);
  } else {
    explicit = explicitInText;
  }

  const risk: RouteDecision["risk"] = HIGH_RISK_RE.test(text)
    ? "high"
    : scores.pstack >= 3 || scores.matt >= 3
      ? "medium"
      : "low";
  const insufficient = baseTotal < 2;

  let agent: SpecialistId;
  let reason: string;
  let ambiguous = false;

  if (explicit) {
    agent = explicit;
    reason = `explicit user instruction: ${explicit} (scores: ${fmt(scores)})`;
  } else {
    const ranked = (Object.entries(scores) as Array<[SpecialistId, number]>).sort((a, b) => b[1] - a[1]);
    const [top, second] = ranked;
    ambiguous = top[1] === second[1] && top[1] > 0;
    if (insufficient) agent = "matt";
    else if (ambiguous) agent = "matt";
    else agent = top[0];

    // Cautious routing: high behavioral risk is never minimal-ceremony work.
    if (agent === "karpathy" && risk === "high") {
      agent = "matt";
      reason = `high-risk task (auth/security/data/payment/production signals) routed cautiously to matt instead of karpathy (scores: ${fmt(scores)})`;
    } else if (insufficient) {
      reason = `insufficient information to classify (total signal score ${baseTotal} < 2); conservative default to matt for normal engineering work (scores: ${fmt(scores)})`;
    } else {
      const why = hits[agent].join(", ");
      reason = `routed to ${agent}: ${why || "highest signal"} (scores: ${fmt(scores)}${ambiguous ? ", ambiguous -> safe middle (matt)" : ""})`;
    }
  }

  // Derived from the task signals/scores, not from the chosen agent.
  const classification: RouteDecision["classification"] =
    scores.pstack >= 3 && scores.pstack > scores.karpathy && scores.pstack > scores.matt
      ? "complex"
      : scores.karpathy >= 3 && scores.karpathy > scores.matt && scores.karpathy > scores.pstack
        ? "trivial"
        : "normal";
  const complexity: RouteDecision["complexity"] =
    classification === "complex" ? "high" : classification === "trivial" || insufficient ? "low" : "medium";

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
    clarificationNeeded: ambiguous || insufficient,
  };
}

function fmt(s: Record<SpecialistId, number>): string {
  return `karpathy=${s.karpathy}, matt=${s.matt}, pstack=${s.pstack}`;
}
