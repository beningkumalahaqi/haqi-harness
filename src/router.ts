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
  /** True when the normalized task exceeded the scoring cap; signals past the cap are unscored (explicit/risk still scan the full text). */
  truncated: boolean;
}

const KARPATHY_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(?:typo\w*|one[- ]line|single\s+line\w*|tiny|(?<!non-)trivial\w*|quick\s+fix\w*|small\s+fix\w*|minor)\b/i, 3, "small/trivial scope"],
  [/\b(?:icons?|spacings?|margins?|paddings?|css|colou?rs?|colou?rings?|label\s+text\w*|wording\w*)\b/i, 3, "cosmetic/small UI tweak"],
  // Bare "rename" is not a cosmetic signal; only a rename of label/text/button/file/docs is.
  [/\brename\w*\b.{0,40}?\b(?:label|text|button|file|docs?|documentation)\b/i, 3, "rename of label/text/button/file"],
  [/\b(?:simpl\w*|minimi[sz]\w*|minimal\w*|less\s+ceremony|just)\b/i, 1, "minimal ceremony requested"],
  [/\b(?:button\w*|text\s+chang\w*|placeholder\w*)\b/i, 2, "small UI modification"],
  [/\b(?:obvious(?:\s+cause)?|locali[sz]\w*|small\s+utility|utility\s+function\w*|config(?:s|uration)?\s+chang\w*)\b/i, 2, "localized/obvious cause"],
];

const PSTACK_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(?:large|big|multi[- ]stage|multi[- ]phase|end[- ]to[- ]end|autonomous\w*|comprehensive\w*)\b/i, 3, "large/multi-stage scope"],
  [/\b(?:architect(?:ure|ural|ed|ing|s)?|redesign(?:e|ed|ing|s)?|migrat\w*|replatform\w*|rewrit\w*)\b/i, 3, "architecture/migration work"],
  [/\b(?:multiple\s+components?|across\s+(?:the|multiple|all)|refactor\w*\s+(?:the\s+)?whole|investigat\w*\s+(?:the\s+)?whole|entire|whole|broad(?:ly|en|ened|ening)?)\b/i, 2, "broad multi-component scope"],
  [/(?:\bcomplex\s+(?:bug\w*|investigat\w*|issue\w*)\b|\broot\s+cause\s+across\b|\bsystematic\w*\b)/i, 2, "complex investigation"],
  [/\b(?:playbook\w*|lifecycle|swarm\w*|arena)\b/i, 1, "explicit comprehensive workflow"],
  // NOTE: frontend+backend+infra co-occurrence is checked with a linear anchor scan (see spanOccurrences); an unbounded `.*.*` chain here was quadratic (ReDoS).
  [/\b(?:spann\w*|full[- ]stack\w*|multiple\s+subsystems?)\b/i, 2, "spans multiple subsystems"],
];

const MATT_SIGNALS: Array<[RegExp, number, string]> = [
  [/\b(?:features?|implement\w*|backends?|apis?\b|endpoints?|databases?|db|data\s+flow\w*|business\s+logic\w*)\b/i, 2, "normal feature/backend work"],
  [/(?:\btdd\b|\btest\w*[- ](?:driven|first)\b|\btests?\s+first\b|\bregression\s+tests?\b|\bfailing\s+tests?\b)/i, 3, "TDD/regression-test focused"],
  [/\b(?:bug\s+fix\w*|fix\s+the\s+bug\w*|fix\s+bug\w*|regressions?|non[- ]trivial\w*)\b/i, 2, "bug fix needing regression tests"],
  [/\b(?:refactor(?:s|ed|ing|ings)?|restructur(?:e|es|ed|ing|ings)?|extract(?:s|ed|ing|ions?)?)\b/i, 1, "behavior-constrained refactoring"],
  [/\b(?:add(?:s|ed|ing)?|build(?:s|ed|ing)?|creat(?:e|es|ed|ing|ions?)?|develop(?:s|ed|ing|ments?)?)\b.{0,120}?\b(?:endpoints?|service(?:s|d|ing)?|modules?|handlers?|rout(?:e|es|ed|ing|ings)?)\b/i, 2, "API/service implementation"],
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

const HOMOGLYPHS: Record<string, string> = {
  "\u0430": "a", "\u0435": "e", "\u043E": "o", "\u0440": "p", "\u0441": "c", "\u0445": "x", "\u0443": "y",
  "\u043A": "k", "\u043C": "m", "\u043D": "h", "\u0442": "t", "\u0432": "b", "\u0456": "i", "\u0458": "j",
  "\u0455": "s", "\u04BB": "h",
  "\u0410": "A", "\u0415": "E", "\u041E": "O", "\u0420": "P", "\u0421": "C", "\u0425": "X", "\u0423": "Y",
  "\u041A": "K", "\u041C": "M", "\u041D": "H", "\u0422": "T", "\u0412": "B", "\u0406": "I", "\u0408": "J",
  "\u03B1": "a", "\u03BF": "o", "\u03B5": "e", "\u03B9": "i", "\u03BA": "k", "\u03BD": "v", "\u03C1": "p",
  "\u03C4": "t", "\u03C5": "u", "\u03C7": "x",
  "\u0391": "A", "\u0392": "B", "\u0395": "E", "\u0397": "H", "\u0399": "I", "\u039A": "K", "\u039C": "M",
  "\u039D": "N", "\u039F": "O", "\u03A1": "P", "\u03A4": "T", "\u03A5": "Y", "\u03A7": "X", "\u0396": "Z",
  "\u03A0": "P", "\u03C0": "p", "\u03C3": "s", "\u03C2": "s", "\u03B7": "n", "\u03BC": "u", "\u03B8": "o", "\u0398": "O",
  "\u0405": "S", "\u0454": "e", "\u0404": "E", "\u0131": "i", "\u017F": "s",
};

/** NFKC folds fullwidth/math alphanumerics; NFKD + mark stripping folds accents (mátt -> matt).
 * Underscores are PRESERVED here (not turned into spaces): tokenize/segment logic treats
 * `then_fix` as one token, while scoring regexes run on a position-aligned space-substituted
 * copy (see classifyTask/detectConstraints). */
function normalizeTask(task: string): string {
  // Fold apostrophe look-alikes BEFORE NFKC/NFKD: U+00B4 (´) decomposes to space+mark under
  // NFKC and would otherwise become a word separator ("don t"), defeating negation folding.
  const preFolded = task.replace(/[\u00B4\u02BC\u02B9\u02C8\u02CA\uFF07]/g, "'");
  return preFolded
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\x00-\x7F]/g, (ch) => HOMOGLYPHS[ch] ?? ch)
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC\u02B9]/g, "'")
    // Backtick used as an apostrophe inside a word ("don`t"): fold only between letters so
    // genuine code-span delimiters (`matt`) are untouched.
    .replace(/(?<=[A-Za-z])`(?=[A-Za-z])/g, "'")
    .replace(/[\u201C\u201D\u00AB\u00BB]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const EXPLICIT_NEG_RE = /\b(?:never|don'?t|do\s+not|not|no|without|whether|avoid|refrain\s+from)\b/gi;
const SIGNAL_NEG_RE = /\b(?:never|don'?t|do\s+not|not|no|without|avoid|refrain\s+from)\b/gi;

// Scoring runs on at most this many normalized chars; signals past the cap are ignored for
// scoring, but explicit mentions and high-risk terms are scanned on the full text, and the
// decision reports `truncated` so callers can see the cap was hit. The cap is measured on the
// NORMALIZED task (post-NFKC/NFKD/homoglyph folding and whitespace collapse), not the raw
// input: NFKC expansion (e.g. ligatures) can push a raw <cap task over it, and mark-stripping /
// whitespace collapse can pull a raw >cap task under it. `truncated` reports exactly that.
const MAX_SCORED_CHARS = 50_000;
// Signal suppression window: a negation suppresses hits within this many tokens after it, same segment.
const SIGNAL_NEG_WINDOW = 6;
// Chain suppression: a suppressed hit also suppresses signal hits within this many tokens after it
// (same segment), so stacked modifiers ("comprehensive redesign") cannot escape the window.
// A chain-suppressed hit does NOT re-arm the chain anchor, and chain suppression may not extend
// past SIGNAL_CHAIN_HORIZON tokens after the originating negation's end token (neg window 6 +
// at most 6 more); both bounds stop indefinite ping-pong through spaced signal words.
const SIGNAL_CHAIN_WINDOW = 3;
const SIGNAL_CHAIN_HORIZON = 12;
// frontend/backend/infra co-occurrence: all three anchors within this many chars (any order).
const SPAN_WINDOW_CHARS = 200;

interface WordToken { start: number; end: number; lower: string }

/** Tokens treat `_` as a word char, so `then_fix` is ONE token (no segment break); scoring
 * regexes run on a space-substituted copy whose positions align 1:1 with this text. */
function tokenize(text: string): WordToken[] {
  const out: WordToken[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9_]+(?:'[A-Za-z]+)?/g)) {
    out.push({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, lower: m[0].toLowerCase() });
  }
  return out;
}

function tokenIndexAt(tokens: WordToken[], pos: number): number {
  let lo = 0, hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid]!.start <= pos) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

/** Clause breaks at ,.;:!? — a dot between digits (v1.2) or before a letter (pstack.io, e.g.) is not one. */
function isPunctBreak(text: string, i: number): boolean {
  const ch = text.charAt(i);
  if (ch === "," || ch === ";" || ch === ":" || ch === "!" || ch === "?") return true;
  if (ch === ".") {
    const prev = text.charAt(i - 1), next = text.charAt(i + 1);
    if (prev >= "0" && prev <= "9" && next >= "0" && next <= "9") return false;
    if (/[A-Za-z]/.test(next)) return false;
    return true;
  }
  return false;
}

/** Segment id per char position, built in one pass. Signal mode also breaks at but/then, spaced dashes, and "to" after a specialist name. */
function buildSegmentAt(text: string, tokenBreakStarts?: ReadonlySet<number>): Int32Array {
  const seg = new Int32Array(text.length + 1);
  let current = 0;
  for (let i = 0; i < text.length; i++) {
    if (tokenBreakStarts?.has(i)) current++;
    seg[i] = current;
    const ch = text.charAt(i);
    if (isPunctBreak(text, i)) current++;
    else if (tokenBreakStarts && ch === "-" && text.charAt(i - 1) === " " && text.charAt(i + 1) === " ") current++;
  }
  seg[text.length] = current;
  return seg;
}

function signalBreakStarts(text: string, tokens: WordToken[]): Set<number> {
  const starts = new Set<number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    // Hyphen-joined compounds ("then-fix", "fix-then") are not standalone clause words: no break.
    const hyphenJoined = text.charAt(tok.start - 1) === "-" || text.charAt(tok.end) === "-";
    if ((tok.lower === "but" || tok.lower === "then") && !hyphenJoined) starts.add(tok.start);
    else if (tok.lower === "to" && i > 0 && ["karpathy", "matt", "pstack", "pocock"].includes(tokens[i - 1]!.lower.split("_").pop() ?? "")) starts.add(tok.start);
  }
  return starts;
}

/** Specialist names (last segment of an underscore-joined token also counts, e.g. `matt_pocock`). */
function isSpecialistToken(lower: string): boolean {
  return ["karpathy", "matt", "pstack", "pocock"].includes(lower.split("_").pop() ?? lower);
}

interface NegEvent { start: number; end: number; endToken: number; segment: number }
interface NegationIndex { segmentAt: Int32Array; tokens: WordToken[]; events: NegEvent[] }

/**
 * All non-idiom negations in one pass. Idioms differ by mode: mentions forgive
 * "never mind"; both modes forgive "without doubt"/"no doubt" (mention mode needs the
 * latter now that `no` negates mentions); signals forgive "not only" but treat
 * "never mind X" as cancelling X, so it still suppresses X's signals.
 */
function buildNegationIndex(text: string, re: RegExp, mode: "signal" | "mention"): NegationIndex {
  const tokens = tokenize(text);
  const segmentAt = buildSegmentAt(text, mode === "signal" ? signalBreakStarts(text, tokens) : undefined);
  const events: NegEvent[] = [];
  const negRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  for (const m of text.matchAll(negRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const endToken = tokenIndexAt(tokens, end - 1);
    if (endToken < 0) continue;
    const word = m[0].toLowerCase().replace(/\s+/g, " ");
    const next = tokens[endToken + 1];
    // Idiom partner may be the next token OR the tail of an underscore-joined token
    // ("no_doubt"): tokens treat `_` as a word char while the negation regex sees spaces.
    const endParts = tokens[endToken]!.lower.split("_");
    const followedBy = (w: string) => next?.lower === w || (endParts.length > 1 && endParts[endParts.length - 1] === w);
    const sameSegment = (next !== undefined && segmentAt[next.start] === segmentAt[start]) || endParts.length > 1;
    const excepted = sameSegment &&
      ((word === "without" && followedBy("doubt")) ||
        (word === "not" && followedBy("only")) ||
        (word === "no" && followedBy("doubt")) ||
        (mode === "mention" && word === "never" && followedBy("mind")));
    if (!excepted) events.push({ start, end, endToken, segment: segmentAt[start]! });
  }
  return { segmentAt, tokens, events };
}

/** End token of the negation suppressing `pos` (same segment, within `maxTokenDistance`), or -1.
 * `resetAfterToken`: negations ending at/before that token index do not suppress (a purpose-`to`
 * boundary intervenes — see classifyTask); -1 disables the reset. */
function suppressingNegEndToken(idx: NegationIndex, pos: number, maxTokenDistance: number, minPos = 0, resetAfterToken = -1): number {
  const hitToken = tokenIndexAt(idx.tokens, pos);
  if (hitToken < 0) return -1;
  let lo = 0, hi = idx.events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (idx.events[mid]!.end <= pos) lo = mid + 1; else hi = mid;
  }
  const hitSegment = idx.segmentAt[pos] ?? 0;
  for (let i = lo - 1; i >= 0; i--) {
    const ev = idx.events[i]!;
    if (ev.endToken <= resetAfterToken) break;
    if (ev.start < minPos) break;
    if (hitToken - ev.endToken > maxTokenDistance) break;
    if (ev.segment !== hitSegment) break;
    return ev.endToken;
  }
  return -1;
}

function isSuppressed(idx: NegationIndex, pos: number, maxTokenDistance: number, minPos = 0, resetAfterToken = -1): boolean {
  return suppressingNegEndToken(idx, pos, maxTokenDistance, minPos, resetAfterToken) >= 0;
}

/** End token of any negation ending before `toTokenIdx` within `maxTokenDistance` of the hit at
 * `pos`, ignoring segments (specialist+to asymmetric rule, where a segment break intervenes), or -1. */
function negBeforeTokenEndToken(idx: NegationIndex, pos: number, maxTokenDistance: number, toTokenIdx: number): number {
  const hitToken = tokenIndexAt(idx.tokens, pos);
  if (hitToken < 0) return -1;
  let lo = 0, hi = idx.events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (idx.events[mid]!.end <= pos) lo = mid + 1; else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    const ev = idx.events[i]!;
    if (hitToken - ev.endToken > maxTokenDistance) break;
    if (ev.endToken < toTokenIdx) return ev.endToken;
  }
  return -1;
}


interface SpanCandidate { pos: number; anchors: number[] }

/** Linear scan: windows where all three anchors occur within SPAN_WINDOW_CHARS (any order).
 * Replaces the old `frontend.*backend.*infra` regex, whose backtracking was quadratic on
 * anchor-dense text. Anchors are token-boundaried (`\bword\b`, plurals allowed; `infra` only as
 * a whole token or as `infrastructure`), so "infrared" and a fused "frontendbackendinfra" token
 * do not count. Each candidate carries the positions of one constituting anchor per kind, so
 * suppression can be judged per anchor (a negated anchor anywhere in the window kills the span). */
function spanOccurrences(lowerText: string): SpanCandidate[] {
  const patterns: Array<RegExp> = [/\bfrontends?\b/g, /\bbackends?\b/g, /\binfra(?:structure)?s?\b/g];
  const anchors: Array<{ pos: number; kind: number }> = [];
  for (let k = 0; k < patterns.length; k++) {
    for (const m of lowerText.matchAll(patterns[k]!)) {
      anchors.push({ pos: m.index ?? 0, kind: k });
    }
  }
  anchors.sort((a, b) => a.pos - b.pos);
  const out: SpanCandidate[] = [];
  const counts = [0, 0, 0];
  let have = 0, left = 0;
  for (let right = 0; right < anchors.length; right++) {
    const ra = anchors[right]!;
    if (counts[ra.kind] === 0) have++;
    counts[ra.kind] = counts[ra.kind]! + 1;
    while (have === 3) {
      const la = anchors[left]!;
      if (ra.pos - la.pos <= SPAN_WINDOW_CHARS) {
        const seen = [false, false, false];
        const positions: number[] = [];
        for (let i = left; i <= right && positions.length < 3; i++) {
          const a = anchors[i]!;
          if (!seen[a.kind]) { seen[a.kind] = true; positions.push(a.pos); }
        }
        out.push({ pos: la.pos, anchors: positions });
      }
      counts[la.kind] = counts[la.kind]! - 1;
      if (counts[la.kind] === 0) have--;
      left++;
    }
  }
  return out;
}

/**
 * Strip '...', "..." and `...` spans in one linear pass (input is normalized, so single-line).
 * Apostrophes inside words (don't, possessives) are not delimiters. A lone backticked
 * specialist name right after a routing verb ("use `matt`") keeps its name.
 */
function stripQuotedSpans(text: string): string {
  const src = text.replace(/\b(use|using|route(?:\s+to)?|assign(?:\s+to)?|let|have)\s+`(karpathy|matt(?:\s+pocock)?|pstack)`/gi, "$1 $2");
  const dq: number[] = [], bt: number[] = [], aposBreaker: number[] = [];
  for (let i = 0; i < src.length; i++) {
    const c = src.charAt(i);
    if (c === '"') dq.push(i);
    else if (c === "`") bt.push(i);
    else if (c === "'" && !/[A-Za-z]/.test(src.charAt(i + 1))) aposBreaker.push(i);
  }
  const skipPast = (arr: number[], p: number, pos: number): number => {
    while (p < arr.length && arr[p]! <= pos) p++;
    return p;
  };
  const out: string[] = [];
  let last = 0, i = 0, pd = 0, pb = 0, pa = 0;
  while (i < src.length) {
    const c = src.charAt(i);
    if (c === '"' || c === "`") {
      const arr = c === '"' ? dq : bt;
      const p = skipPast(arr, c === '"' ? pd : pb, i);
      if (p < arr.length) {
        const close = arr[p]!;
        out.push(src.slice(last, i), " ");
        last = close + 1;
        i = close + 1;
        if (c === '"') pd = p + 1; else pb = p + 1;
        continue;
      }
    } else if (c === "'" && (i === 0 || !/[A-Za-z0-9]/.test(src.charAt(i - 1)))) {
      pa = skipPast(aposBreaker, pa, i);
      // First apostrophe not followed by a letter closes; followed by a digit it fails instead.
      if (pa < aposBreaker.length && !/[0-9]/.test(src.charAt(aposBreaker[pa]! + 1))) {
        const close = aposBreaker[pa]!;
        out.push(src.slice(last, i), " ");
        last = close + 1;
        i = close + 1;
        pa++;
        continue;
      }
    }
    i++;
  }
  out.push(src.slice(last));
  return out.join("");
}

/** `fullNormalized` is the complete normalized task (underscores preserved). Explicit-mention
 * scanning runs on the FULL text (cheap linear regexes) so a mention past the scoring cap still
 * counts; the minimal/investigate/plan restriction checks use the capped, space-substituted copy. */
function detectConstraints(fullNormalized: string): { constraints: string[]; explicitInText?: SpecialistId } {
  const task = fullNormalized.slice(0, MAX_SCORED_CHARS).replace(/_/g, " ");
  const constraints: string[] = [];
  let explicitInText: SpecialistId | undefined;

  // Explicit specialist mentions: use/using, route to, assign (to), let/have <specialist> handle.
  // Detection runs on a quote-stripped copy so quoted examples never count. A name directly
  // followed by ".<letter>" (pstack.io) is a domain, not a mention. Mention negation is
  // clause-wide (any earlier negation in the segment, since the previous mention); idiom
  // negations ("never mind" etc.) do not negate. The `using` form with a possessive name
  // ("using karpathy's approach") is not explicit.
  const explicitRaw = stripQuotedSpans(fullNormalized);
  // Regex sees spaces; negation tokens come from the underscore-preserving copy (positions align 1:1).
  const explicitTask = explicitRaw.replace(/_/g, " ");
  const explicitRe = /\b(use|using)\s+(karpathy|matt(?:\s+pocock)?|pstack)\b(?!\.[A-Za-z])|\broute\w*\s+(?:(?:this\s+task|this|it|the\s+task)\s+)?to\s+(karpathy|matt(?:\s+pocock)?|pstack)\b(?!\.[A-Za-z])|\bassign\w*\s+(?:(?:this\s+task|this|it)\s+)?(?:to\s+)?(karpathy|matt(?:\s+pocock)?|pstack)\b(?!\.[A-Za-z])|\b(?:let|have)\s+(karpathy|matt(?:\s+pocock)?|pstack)\s+handle\b/gi;
  const negIndex = buildNegationIndex(explicitRaw, EXPLICIT_NEG_RE, "mention");
  let prevEnd = 0;
  for (const match of explicitTask.matchAll(explicitRe)) {
    const raw = match[2] ?? match[3] ?? match[4] ?? match[5];
    const idx = match.index ?? 0;
    if (raw) {
      const negated = isSuppressed(negIndex, idx, Number.POSITIVE_INFINITY, prevEnd);
      const afterName = explicitTask.slice(idx + match[0].length, idx + match[0].length + 2).toLowerCase();
      const possessiveUsing = match[1]?.toLowerCase() === "using" && afterName.startsWith("'s");
      if (!negated && !possessiveUsing) {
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
 * Scoring signals are capped at MAX_SCORED_CHARS (`truncated` reports this), but explicit
 * mentions and high-risk terms scan the full text; truncated non-explicit decisions clarify.
 */
export function classifyTask(task: string, explicitAgent?: SpecialistId): RouteDecision {
  const fullText = normalizeTask(task);
  // Post-normalization length vs the cap (see MAX_SCORED_CHARS): NFKC expansion/contraction
  // and whitespace collapse mean this can differ from the raw input length either way.
  const truncated = fullText.length > MAX_SCORED_CHARS;
  // Extend the scored slice to the end of a token straddling the cap (bounded by that token's
  // length), so a signal token that starts before the cap is scored whole instead of sliced
  // mid-word and lost. `truncated` still reports the cap was exceeded.
  let scoredEnd = Math.min(fullText.length, MAX_SCORED_CHARS);
  if (truncated) {
    const before = fullText.charAt(MAX_SCORED_CHARS - 1), atCap = fullText.charAt(MAX_SCORED_CHARS);
    if (before && atCap && !/\s/.test(before) && !/\s/.test(atCap)) {
      scoredEnd = MAX_SCORED_CHARS + 1;
      while (scoredEnd < fullText.length && !/\s/.test(fullText.charAt(scoredEnd))) scoredEnd++;
    }
  }
  const text = fullText.slice(0, scoredEnd);
  // Signals score on quote-stripped text so quoted negations/examples cannot suppress or create hits.
  // Scoring regexes see a space-substituted copy (underscores preserved for tokenize/segments);
  // substitution is 1 char -> 1 char, so positions align between the two copies.
  const scoreRaw = stripQuotedSpans(text);
  const scoreText = scoreRaw.replace(/_/g, " ");
  const negIndex = buildNegationIndex(scoreRaw, SIGNAL_NEG_RE, "signal");
  const scores: Record<SpecialistId, number> = { karpathy: 0, matt: 0, pstack: 0 };
  const hits: Record<SpecialistId, string[]> = { karpathy: [], matt: [], pstack: [] };

  // Collect every signal occurrence, then judge suppression in document order so chain
  // propagation and purpose-`to` resets see hits in the order they appear in the text.
  interface Occurrence { pos: number; tokenIdx: number; rowKey: string; agent: SpecialistId; weight: number; label: string; singleToken: boolean; spanAnchors?: number[] }
  const occurrences: Occurrence[] = [];
  const rowMeta = new Map<string, { agent: SpecialistId; weight: number; label: string }>();
  const collect = (table: Array<[RegExp, number, string]>, agent: SpecialistId) => {
    for (const [re, w, label] of table) {
      const rowKey = `${agent}#${rowMeta.size}`;
      rowMeta.set(rowKey, { agent, weight: w, label });
      const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
      for (const m of scoreText.matchAll(globalRe)) {
        const at = m.index ?? 0;
        const tokenIdx = tokenIndexAt(negIndex.tokens, at);
        if (tokenIdx >= 0) occurrences.push({ pos: at, tokenIdx, rowKey, agent, weight: w, label, singleToken: !/\s/.test(m[0]) });
      }
    }
  };
  collect(KARPATHY_SIGNALS, "karpathy");
  collect(MATT_SIGNALS, "matt");
  collect(PSTACK_SIGNALS, "pstack");
  // frontend+backend+infra co-occurrence (linear scan, no backtracking regex).
  {
    const rowKey = `pstack#${rowMeta.size}`;
    rowMeta.set(rowKey, { agent: "pstack", weight: 2, label: "spans multiple subsystems" });
    for (const cand of spanOccurrences(scoreText.toLowerCase())) {
      const tokenIdx = tokenIndexAt(negIndex.tokens, cand.pos);
      if (tokenIdx >= 0) occurrences.push({ pos: cand.pos, tokenIdx, rowKey, agent: "pstack", weight: 2, label: "spans multiple subsystems", singleToken: false, spanAnchors: cand.anchors });
    }
  }
  occurrences.sort((a, b) => a.tokenIdx - b.tokenIdx || a.pos - b.pos);

  // `to` boundaries: specialist+to is a segment break (signalBreakStarts) AND a negation reset;
  // a purpose-`to` immediately after a suppressed signal hit also resets ("don't redesign to fix
  // typo": redesign suppressed, typo scores). Tradeoff (documented): after specialist+to, the
  // FIRST following token stays suppressed by a pre-`to` negation ("don't use pstack to redesign"
  // -> redesign suppressed + chain), while later tokens score ("…to fix typo" -> typo scores).
  // The first-token rule applies only to SINGLE-token matches: a multi-token purpose match
  // starting at that token ("…to fix the bug") scores like the `quickly fix the bug` variant.
  const tokens = negIndex.tokens;
  const specialistToTokens = new Set<number>();
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i]!.lower === "to" && isSpecialistToken(tokens[i - 1]!.lower)) specialistToTokens.add(i);
  }
  const firstAfterSpecialistTo = new Set<number>([...specialistToTokens].map((i) => i + 1));

  const rowHit = new Set<string>();
  const suppressedTokens = new Set<number>();
  let lastSuppressedToken = -1;
  let lastSuppressedPos = -1;
  // End token of the negation originating the current chain; chain suppression cannot
  // reach past chainOriginToken + SIGNAL_CHAIN_HORIZON.
  let chainOriginToken = -1;
  let resetAfterToken = -1;
  let scanToken = -1;
  for (const occ of occurrences) {
    for (let t = scanToken + 1; t < occ.tokenIdx; t++) {
      if (tokens[t]!.lower !== "to") continue;
      if (specialistToTokens.has(t) || suppressedTokens.has(t - 1)) {
        resetAfterToken = Math.max(resetAfterToken, t);
        lastSuppressedToken = -1;
        lastSuppressedPos = -1;
        chainOriginToken = -1;
      }
    }
    scanToken = Math.max(scanToken, occ.tokenIdx - 1);
    // Direct negation suppression, with the originating negation's end token. Span
    // candidates are judged per constituting anchor: any suppressed anchor kills the span.
    let suppressed = false;
    let directNegEnd = -1;
    let directTokenIdx = -1;
    let directPos = -1;
    if (occ.spanAnchors) {
      for (const ap of occ.spanAnchors) {
        let negEnd = suppressingNegEndToken(negIndex, ap, SIGNAL_NEG_WINDOW, 0, resetAfterToken);
        const at = tokenIndexAt(tokens, ap);
        if (negEnd < 0 && firstAfterSpecialistTo.has(at)) {
          negEnd = negBeforeTokenEndToken(negIndex, ap, SIGNAL_NEG_WINDOW, at - 1);
        }
        if (negEnd >= 0) { suppressed = true; directNegEnd = negEnd; directTokenIdx = at; directPos = ap; break; }
      }
    } else {
      let negEnd = suppressingNegEndToken(negIndex, occ.pos, SIGNAL_NEG_WINDOW, 0, resetAfterToken);
      if (negEnd < 0 && occ.singleToken && firstAfterSpecialistTo.has(occ.tokenIdx)) {
        negEnd = negBeforeTokenEndToken(negIndex, occ.pos, SIGNAL_NEG_WINDOW, occ.tokenIdx - 1);
      }
      if (negEnd >= 0) { suppressed = true; directNegEnd = negEnd; directTokenIdx = occ.tokenIdx; directPos = occ.pos; }
    }
    if (!suppressed && lastSuppressedToken >= 0) {
      const lastSeg = negIndex.segmentAt[lastSuppressedPos] ?? 0;
      const targets: Array<{ pos: number; tokenIdx: number }> = occ.spanAnchors
        ? occ.spanAnchors.map((ap) => ({ pos: ap, tokenIdx: tokenIndexAt(tokens, ap) }))
        : [{ pos: occ.pos, tokenIdx: occ.tokenIdx }];
      for (const tgt of targets) {
        // >= 0: a span's directly-suppressed anchor can sit ahead of not-yet-processed
        // occurrences between the span's first anchor and that anchor; those earlier
        // tokens must not be chain-suppressed backwards.
        if (tgt.tokenIdx >= lastSuppressedToken && tgt.tokenIdx - lastSuppressedToken <= SIGNAL_CHAIN_WINDOW &&
          tgt.tokenIdx <= chainOriginToken + SIGNAL_CHAIN_HORIZON &&
          (negIndex.segmentAt[tgt.pos] ?? 0) === lastSeg) {
          suppressed = true;
          break;
        }
      }
    }
    if (suppressed) {
      suppressedTokens.add(occ.tokenIdx);
      if (occ.spanAnchors) for (const ap of occ.spanAnchors) suppressedTokens.add(tokenIndexAt(tokens, ap));
      // Only a directly-negated hit anchors (and originates) a chain; a chain-suppressed
      // hit must not re-arm it, or suppression ping-pongs indefinitely token by token.
      if (directNegEnd >= 0) {
        lastSuppressedToken = directTokenIdx;
        lastSuppressedPos = directPos;
        chainOriginToken = directNegEnd;
      }
    } else {
      rowHit.add(occ.rowKey);
    }
  }
  for (const [rowKey, meta] of rowMeta) {
    if (!rowHit.has(rowKey)) continue;
    scores[meta.agent] += meta.weight;
    hits[meta.agent].push(meta.label);
  }

  const baseTotal = scores.karpathy + scores.matt + scores.pstack;
  // Length is only a weak tie-breaker signal; it must never be the sole signal (see insufficient below),
  // and it is applied only when pstack already has signal score, so length alone never flips a tie.
  if (text.length > 400 && scores.pstack > 0) {
    scores.pstack += 1;
    hits.pstack.push("detailed/multi-part request");
  }

  const { constraints, explicitInText } = detectConstraints(fullText);
  let explicit: SpecialistId | undefined;
  if (explicitAgent) {
    // The --agent flag wins over any text mention; emit exactly one explicit constraint.
    explicit = explicitAgent;
    for (let i = constraints.length - 1; i >= 0; i--) {
      if (constraints[i]?.startsWith("explicit:")) constraints.splice(i, 1);
    }
    constraints.unshift(`explicit:${explicit}`);
  } else {
    explicit = explicitInText;
  }

  // High-risk terms scan the FULL text (linear regexes), so risk past the scoring cap still counts.
  const risk: RouteDecision["risk"] = HIGH_RISK_RE.test(fullText.replace(/_/g, " "))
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
    const top = ranked[0]!;
    const second = ranked[1]!;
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
    // Truncated tasks may have decisive signals past the cap; flag for clarification unless explicit.
    clarificationNeeded: explicit ? false : ambiguous || insufficient || truncated,
    truncated,
  };
}

function fmt(s: Record<SpecialistId, number>): string {
  return `karpathy=${s.karpathy}, matt=${s.matt}, pstack=${s.pstack}`;
}
