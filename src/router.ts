import type { SpecialistId } from "./agents.js";

export interface RouteDecision {
  agent: SpecialistId;
  reason: string;
  scores: Record<SpecialistId, number>;
  explicit: boolean;
  ambiguous: boolean;
}

const KARPATHY_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(typo|one[- ]line|single line|tiny|trivial|quick fix|small fix|minor)\b/i, 3, "small/trivial scope"],
  [/\b(icon|spacing|margin|padding|color|colour|label text|rename|wording)\b/i, 3, "cosmetic/small UI tweak"],
  [/\b(simple|minimi[sz]e|minimal|less ceremony|just)\b/i, 1, "minimal ceremony requested"],
  [/\b(button|text change|placeholder)\b/i, 2, "small UI modification"],
];

const PSTACK_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(large|big|multi[- ]stage|multi[- ]phase|end[- ]to[- ]end|autonomous|comprehensive)\b/i, 3, "large/multi-stage scope"],
  [/\b(architecture|redesign|migration|migrate|replatform|rewrite)\b/i, 3, "architecture/migration work"],
  [/\b(multiple components|across (the|multiple)|refactor (the )?whole|investigate (the )?whole|broad)\b/i, 2, "broad multi-component scope"],
  [/\b(complex (bug|investigation|issue)|root cause across|systematic)\b/i, 2, "complex investigation"],
  [/\b(playbook|lifecycle|swarm|arena)\b/i, 1, "explicit comprehensive workflow"],
];

const MATT_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(feature|implement|backend|api|endpoint|database|db|data flow|business logic)\b/i, 2, "normal feature/backend work"],
  [/\b(tdd|test[- ]first|regression test|failing test)\b/i, 3, "TDD/regression-test focused"],
  [/\b(bug fix|fix the bug|fix bug|regression)\b/i, 2, "bug fix needing regression tests"],
  [/\b(refactor|restructure|extract)\b/i, 1, "behavior-constrained refactoring"],
  [/\b(add|build|create|develop)\b.*\b(endpoint|service|module|handler|route)\b/i, 2, "API/service implementation"],
];

/**
 * Deterministic routing (also encoded in agents/main.md for interactive use).
 * Prefers the simplest appropriate specialist; explicit --agent always wins.
 * Language alone never decides. Ties/conflicts -> matt (safe middle) + ambiguous flag.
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

  // Long/complex phrasing leans pstack even without keywords.
  if (task.length > 400) {
    scores.pstack += 1;
    hits.pstack.push("detailed/multi-part request");
  }

  if (explicitAgent) {
    return {
      agent: explicitAgent,
      reason: `explicit --agent=${explicitAgent} (scores: ${fmt(scores)})`,
      scores,
      explicit: true,
      ambiguous: false,
    };
  }

  const ranked = (Object.entries(scores) as Array<[SpecialistId, number]>).sort((a, b) => b[1] - a[1]);
  const [top, second] = ranked;
  const ambiguous = top[1] === second[1] && top[1] > 0;
  let agent: SpecialistId;
  if (top[1] === 0) agent = "matt";
  else if (ambiguous) agent = "matt";
  else if (top[0] === "karpathy" && scores.pstack >= 3) agent = "pstack";
  else agent = top[0];

  const why = hits[agent].join(", ");
  return {
    agent,
    reason:
      top[1] === 0
        ? `no strong signals; defaulting to matt for normal engineering work (scores: ${fmt(scores)})`
        : `routed to ${agent}: ${why || "highest signal"} (scores: ${fmt(scores)}${ambiguous ? ", ambiguous -> safe middle (matt)" : ""})`,
    scores,
    explicit: false,
    ambiguous,
  };
}

function fmt(s: Record<SpecialistId, number>): string {
  return `karpathy=${s.karpathy}, matt=${s.matt}, pstack=${s.pstack}`;
}
