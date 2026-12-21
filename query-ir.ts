// ---------------------------------------------------------------------------
// Query IR — one lexical pass behind every query analysis
// ---------------------------------------------------------------------------
interface QueryTermIR {
  text: string;
  raw: string;
  start: number;
  end: number;
  regexValue: boolean;
}
interface QueryGroupIR {
  start: number;
  close: number;
}
interface QueryIR {
  query: string;
  terms: QueryTermIR[];
  regexSpans: Array<{ start: number; end: number }>;
  atoms: string[];
  pipes: number[];
  topPipes: number[];
  groups: QueryGroupIR[];
}
const QUERY_IR_CACHE_MAX = 64;
const queryIrCache = new Map<string, QueryIR>();

export function lexQuery(query: string): QueryIR {
  const cached = queryIrCache.get(query);
  if (cached) return cached;

  const terms: QueryTermIR[] = [];
  const regexSpans: Array<{ start: number; end: number }> = [];
  let inQuotes = false;
  let i = 0;
  while (i < query.length) {
    while (i < query.length && !inQuotes && /\s/.test(query[i])) i++;
    if (i >= query.length) break;
    const start = i;
    let cur = "";
    while (i < query.length) {
      const ch = query[i];
      if (ch === '"') {
        // Drop exactly ONE trailing backslash before a closing quote; the raw span keeps the original text.
        if (inQuotes && cur.endsWith("\\")) cur = cur.slice(0, -1);
        inQuotes = !inQuotes;
        cur += ch;
        i++;
        continue;
      }
      if (/\s/.test(ch) && !inQuotes) break;
      cur += ch;
      i++;
    }
    if (cur !== "") {
      const regexValue = /^regex:\S/i.test(cur);
      terms.push({ text: cur, raw: query.slice(start, i), start, end: i, regexValue });
      if (regexValue) regexSpans.push({ start, end: i });
    }
  }

  const atoms: string[] = [];
  const pipes: number[] = [];
  const topPipes: number[] = [];
  const stack: number[] = [];
  const closeByStart = new Map<number, number>();
  const candidateStarts: number[] = [];
  let cur = "";
  const flush = () => {
    if (cur !== "") {
      atoms.push(cur);
      cur = "";
    }
  };
  let sp = 0;
  let inQuote = false;
  for (let j = 0; j < query.length; j++) {
    while (sp < regexSpans.length && j >= regexSpans[sp].end) sp++;
    if (sp < regexSpans.length && j >= regexSpans[sp].start && j < regexSpans[sp].end) {
      cur += query.slice(j, regexSpans[sp].end);
      j = regexSpans[sp].end - 1;
      continue;
    }
    const ch = query[j];
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (!inQuote) {
      if (ch === "<") {
        stack.push(j);
        if (query[j - 1] !== ":") candidateStarts.push(j);
        cur += ch;
        continue;
      }
      if (ch === ">" && stack.length > 0 && !comparatorGt(query, j)) {
        const opener = stack.pop()!;
        closeByStart.set(opener, j);
        cur += ch;
        continue;
      }
      if (ch === "|" && stack.length === 0) {
        flush();
        if (atoms.length > 0) pipes.push(atoms.length - 1);
        topPipes.push(j);
        continue;
      }
      if (stack.length === 0 && /\s/.test(ch)) {
        flush();
        continue;
      }
    }
    cur += ch;
  }
  flush();
  const groups: QueryGroupIR[] = candidateStarts.map((start) => ({
    start,
    close: closeByStart.get(start) ?? -1,
  }));
  const ir: QueryIR = { query, terms, regexSpans, atoms, pipes, topPipes, groups };
  if (queryIrCache.size >= QUERY_IR_CACHE_MAX) queryIrCache.clear();
  queryIrCache.set(query, ir);
  return ir;
}

// es.exe ANDs separate arguments and parses each argument as query text. Quotes are kept in the term so a spaced function value stays one argument; `-argv` preserves them through CommandLineToArgvW.
export function splitQueryTerms(q: string): string[] {
  return lexQuery(q).terms.map((t) => t.text);
}

/** Raw spans of glued regex:<value> terms. Their `|`, `<`, `>` and parens are regex grammar, not
 * Everything joins or groups; queryAtoms/topLevelAlternatives/groupsIn skip them as opaque spans. */
export function regexValueSpans(text: string): Array<{ start: number; end: number }> {
  return lexQuery(text).regexSpans.map((s) => ({ start: s.start, end: s.end }));
}

/** Split at top-level `|` (outside quotes and `<...>`); a `>` glued to word: is a comparator, not a closer. */
export function topLevelAlternatives(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const p of lexQuery(text).topPipes) {
    out.push(text.slice(start, p));
    start = p + 1;
  }
  out.push(text.slice(start));
  return out;
}

export function queryAtoms(query: string): { atoms: string[]; pipes: number[] } {
  const ir = lexQuery(query);
  return { atoms: ir.atoms.slice(), pipes: ir.pipes.slice() };
}

/** Every `<...>` group left to right, with three guards: `<` glued to `:` is a function argument, quoted `<` is literal, and the first regex term is the pattern. Unclosed `<` runs to the end and nested groups still count. */
export function groupsIn(
  query: string,
  patternIndex = -1,
): Array<{ body: string; end: number; start: number; text: string }> {
  const ir = lexQuery(query);
  let patStart = -1;
  let patEnd = -1;
  if (patternIndex === 0) {
    const pat = ir.terms[0]?.text ?? "";
    if (pat !== "") {
      patStart = query.indexOf(pat);
      patEnd = patStart + pat.length;
    }
  }
  const out: Array<{ body: string; end: number; start: number; text: string }> = [];
  const MAX_GROUPS = 128;
  for (const g of ir.groups) {
    if (patStart >= 0 && g.start >= patStart && g.start < patEnd) continue;
    const bodyEnd = g.close === -1 ? query.length : g.close;
    const end = bodyEnd + 1;
    out.push({
      body: query.slice(g.start + 1, bodyEnd),
      end,
      start: g.start,
      text: query.slice(g.start, end),
    });
    if (out.length >= MAX_GROUPS) break;
  }
  return out;
}



/** True when the `>` at index `i` belongs to a glued comparator function so the group stays open past it. The admitted list is measured behaviour; readings that could not be settled stay CLOSED. */
const COMPARATOR_ARG_FUNCTIONS =
  /^(size|len|child-?count|child-?file-?count|child-?folder-?count|descendant-?count|hard-?link-?count|run-?count|date-?run|parent-?count|dm|dc|da|datemodified|datecreated|dateaccessed|height|width|bit-?depth|date-?taken|duration|channels|sample-?rate|bit-?rate):$/i;

function comparatorGt(query: string, i: number): boolean {
  if (query[i] !== ">" || query[i - 1] !== ":") return false;
  let j = i - 2;
  while (j >= 0 && /[A-Za-z0-9_-]/.test(query[j])) j--;
  const word = query.slice(j + 1, i - 1);
  return word.length > 0 && COMPARATOR_ARG_FUNCTIONS.test(`${word}:`);
}



export type { QueryGroupIR, QueryIR, QueryTermIR };
