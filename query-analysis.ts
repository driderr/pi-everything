import { groupsIn, splitQueryTerms, topLevelAlternatives } from "./query-ir";

/** First term in this query that Everything can only evaluate by scanning the whole index; null when none. Returns the spelling so callers can name it. */
function unindexedTermOf(query: string): string | null {
  for (const t of splitQueryTerms(query)) {
    const s = scanTermOf(t);
    if (s) return s;
  }
  return null;
}

/** The header clause for a count that did not answer: empty when nothing in the query scans, so the header
 *  stays silent rather than guessing a term. */
function unindexedTermClause(query: string): string {
  const term = unindexedTermOf(query);
  return term === null ? "" : `; it uses ${term}, a term this index does not carry, which scans every entry`;
}

/** The scan-only term a query consists of ENTIRELY, or null when anything else narrows the candidate set. A grouped or mixed query keeps the normal leash. */
// Measured: `dc:2026-11-01 ext:exe` answered 97 in 116 ms (2026-11-06); the older reading was 99 in 2 s on 2026-11-04.
export function soleScanOnlyTerm(terms: string[]): string | null {
  // ONE rule with scanTermOf: an empty `attrib:` answers the whole index; every other scan-only term must match.
  if (terms.length === 0) return null;
  if (!terms.every((t) => scanTermOf(t) !== null)) return null;
  // Name every un-indexed family in query order; a caller who dropped one must not hit another unnamed one.
  const named = [...new Set(terms.map((t) => {
    const m = /^(?:!)?([A-Za-z]+):/i.exec(t);
    return m ? `${m[1].toLowerCase()}:` : "dc:";
  }))];
  return named.join(", ");
}
/** Classify a term as scan-only (`dc:`/`da:`/`datecreated:`/`dateaccessed:`/`dateacquired:`, `attrib:`/`attributes:`/`attribute:`, `content:`, `latitude:`, `longitude:`). A leading `!` or `<` is stripped; a leading `(` or quote is a literal name. Empty `attrib:` and a directory-only `attributes:d` value are indexed and not scan-only. */
function scanTermOf(text: string): string | null {
  const core = text.replace(/^[!<\s]+/, "").replace(/[)\s]+$/, "");
  const m = /^(datecreated|dateaccessed|dateacquired|latitude|longitude|dc|da|attrib|attributes|attribute|content):(.*)$/i.exec(core);
  if (!m) return null;
  // Empty `attrib:` answers the whole index; every other scan-only term scans even with an empty argument.
  if (/^attrib/i.test(m[1]) && m[2] === "") return null;
  // `attributes:d` is the indexed DIRECTORY filter (decorated !/>/< ignored by es.exe); any other value of this family walks.
  if (/^attrib/i.test(m[1]) && /^[<>!]?d$/i.test(m[2])) return null;
  return `${m[1].toLowerCase()}:`;
}

/** True for a term that matches the whole index (so ANDing it restricts nothing): bare `*`/`<`, empty `regex|len|type|ancestor|path|name|dm|attrib...:` terms, and empty modifier/prefix terms. */
function wholeIndexTerm(text: string): boolean {
  const core = text.replace(/^\s+/, "").replace(/\s+$/, "");
  return core === "<" || core === "*" || core === "**" || core === "***"
    || /^(regex|len|type|ancestor|path|name|dm|attrib|attributes|attribute):$/i.test(core)
    || /^(no-)?(ww|whole-word|case|prefix|suffix|start-with|end-with|soundex|ignore-punctuation|ignore-whitespace|diacritics|wildcards|ascii|fullpath|dotall|\^|\$):$/i
      .test(core);
}

/** True for a term that supplies search criteria (not scan-only, not whole-index, not a bare operator). */
function narrowingTermText(text: string): boolean {
  const core = text.replace(/^\s+/, "").replace(/\s+$/, "");
  // A bare operator character restricts nothing: `andParts` hands the bang of a `!<G>` query over as its own
  // term, and counting it as narrowing hid `!<…answertrim | dc:today>` from the refusal (round 68).
  if (core === "" || /^[!()]+$/.test(core)) return false;
  return scanTermOf(core) === null && !wholeIndexTerm(core);
}


/** One ANDed expression cut into its plain terms and its `<...>` groups (spans from groupsIn, so a function
 *  argument and a quoted `<` stay terms). */
function andParts(text: string): Array<{ kind: "term"; text: string } | { kind: "group"; body: string }> {
  const out: Array<{ kind: "term"; text: string } | { kind: "group"; body: string }> = [];
  const pushTerms = (chunk: string) => {
    for (const t of splitQueryTerms(chunk)) out.push({ kind: "term", text: t });
  };
  let pos = 0;
  for (const g of groupsIn(text, -1)) {
    // groupsIn reports EVERY group, a nested one as its own entry right after the group holding it. Taking
    // both spans would leave the outer group's closing `>` behind as a term of its own, and one `>` is
    // non-empty text, so it would read as a narrowing term and hide the shape (`<AQ | <dc:today | *.bin>>`
    // came back unrestricted for exactly that reason). A group already inside a taken span is skipped.
    if (g.start < pos) continue;
    pushTerms(text.slice(pos, g.start));
    out.push({ kind: "group", body: g.body });
    pos = g.end;
  }
  pushTerms(text.slice(pos));
  return out;
}

/** Which term of ONE KIND is asked of the whole index, and whether a union put it there. An AND restricts every part; a union alternative does not, and an unrescued term inside a group frees the group too. `rules` supplies the term kind and what counts as narrowing. */
interface SideRules {
  /** The term this analysis hunts, named the way its refusal names it, or null when this term is not one. */
  classify: (text: string) => string | null;
  /** Whether this term bounds a search for the OTHER parts of its AND. */
  narrows: (text: string) => boolean;
}
const SCAN_SIDE_RULES: SideRules = { classify: (t) => scanTermOf(t), narrows: (t) => narrowingTermText(t) };
/** A per-entry value function rescues its own AND no more than a scan term does (Everything still walks to
 *  answer for it), so it is taken out of `narrows`. That is the ONLY difference from the scan rules. */
const PROPERTY_SIDE_RULES: SideRules = {
  classify: (t) => perEntryTermOf(t),
  narrows: (t) => narrowingTermText(t) && perEntryTermOf(t) === null,
};

function unrescuedSideBy(
  text: string,
  depth: number,
  rules: SideRules,
): { term: string; union: boolean } | null {
  if (depth > 8) return null;
  const alts = topLevelAlternatives(text.trim());
  if (alts.length > 1) {
    for (const alt of alts) {
      const inner = unrescuedSideBy(alt, depth + 1, rules);
      if (inner) return { term: inner.term, union: true };
    }
    return null;
  }
  const parts = andParts(text);
  if (parts.length === 0) return null;
  for (const p of parts) {
    if (p.kind === "term") {
      if (rules.narrows(p.text)) return null;
      continue;
    }
    if (!unrescuedSideBy(p.body, depth + 1, rules) && splitQueryTerms(p.body).length > 0) return null;
  }
  for (const p of parts) {
    if (p.kind === "term") {
      const term = rules.classify(p.text);
      if (term) return { term, union: false };
      continue;
    }
    const inner = unrescuedSideBy(p.body, depth + 1, rules);
    if (inner) return inner;
  }
  return null;
}

function unrescuedScanSide(
  text: string,
  depth: number,
): { term: string; union: boolean } | null {
  return unrescuedSideBy(text, depth, SCAN_SIDE_RULES);
}

/** A per-entry value function asked of the whole index (nothing narrows it), refused for counts and lists. `patternIndex` is ignored because a `word:` prefix inside a `-regex` pattern is still a function. */
export function perEntryPropertyAsk(
  query: string,
): { term: string; union: boolean; why: "perEntryProperty"; columns?: string[] } | null {
  const hit = unrescuedSideBy(query, 0, PROPERTY_SIDE_RULES);
  if (!hit) return null;
  // Name every un-indexed column in the AND (sorted by name); a union side keeps its own name.
  const cols = hit.union ? [] : [...new Set(splitQueryTerms(query)
    .map((t) => perEntryTermOf(t)).filter((t): t is string => t !== null))];
  return { term: hit.term, union: hit.union, why: "perEntryProperty",
    columns: cols.length > 1 ? cols.sort((a, b) => a.localeCompare(b)) : undefined };
}

/** A scan-only term on ONE SIDE of a union with nothing ANDed onto it. Under `regex: true` the first term is the pattern, so `patternIndex === 0` keeps the normal leash. */
export function unionScanOnlyTerm(query: string, patternIndex = -1): string | null {
  if (patternIndex === 0) return null;
  const hit = unrescuedScanSide(query, 0);
  return hit && hit.union ? hit.term : null;
}

/** Why this query's count cannot be returned, or null when it is askable. */
export interface ScanSkip {
  term: string;
  union: boolean;
  why?: "neverCountable" | "perEntryProperty" | "propertyWalkWide";
  /** `propertyWalkWide` only: the entries the ANDed partners match, and what this leash can pay for. */
  rows?: number;
  /** `propertyWalkWide` only, and only when the query carries more than one: EVERY per-entry column priced, and
   *  `usPerRow` is their SUM. `term` is the dominant one. */
  columns?: string[];
  leaseRows?: number;
  leaseMs?: number;
  usPerRow?: number;
}

/** `da:`/`dateaccessed:` is never countable on this box; a place-scoped `da:` listing is also refused because density is not readable from the query. */
const NEVER_COUNTABLE = /^(da|dateaccessed):/i;

/** Un-indexed per-entry value functions: answering for one tests every entry. This regex is the single spelling set the refusals quote. */
const PER_ENTRY_PROPERTY_FUNCTIONS = /^(latitude|longitude|dateacquired|width|height|page-count|pagecount|page_count|author|bitrate|duration|channels|sample-rate|samplerate|sample_rate|dimensions|date-taken|datetaken|date_taken|artist|title|album|genre|comment|description|copyright|company|dateprinted|date-printed|date-acquired|bitdepth|bit-depth|bit-rate|framerate|frame-rate|orientation|keywords|cameramodel|camera-model|camera-maker|hard-link-count|hardlink-count|hardlinkcount):/i;

/** Number of spellings admitted by PER_ENTRY_PROPERTY_FUNCTIONS, derived so refusal text cannot drift. */
const PER_ENTRY_PROPERTY_SPELLINGS = (() => {
  const src = PER_ENTRY_PROPERTY_FUNCTIONS.source;
  return src.slice(src.indexOf("(") + 1, src.lastIndexOf(")")).split("|").length;
})();

/** The per-entry value function a term names, or null. Head strip matches scanTermOf; `(` and quotes make literal names. */
export function perEntryTermOf(text: string): string | null {
  const core = text.replace(/^[!<\s]+/, "").replace(/[)\s]+$/, "");
  if (!PER_ENTRY_PROPERTY_FUNCTIONS.test(core)) return null;
  const m = /^([A-Za-z][A-Za-z0-9_-]*):/i.exec(core);
  return m ? `${m[1].toLowerCase()}:` : null;
}

interface PropertyWalkPrice { match?: RegExp; countUs: number; listUs: number; listOtherUs?: number }

/** Default pair: count 170 us/entry (an ACCEPTED walk is one that fits the leash even at the slowest speed this box has shown, and the constant promises nothing about refusals); list 1,000 us/entry caps the list lease at 30,000 entries. */
const PROPERTY_WALK_DEFAULT: PropertyWalkPrice = { countUs: 170, listUs: 1000 };

/** Per-column exceptions to the default pair; `orientation:` has a cheap list price only for `>`/`>=` + digit raw terms.
 *  `dimensions:` count 1,000 us/entry (15,000-entry lease), list 5,000 us/entry (6,000-entry lease): floors above measured drives. Five 0-match corpora included 2,098 and 2,186 us; a 4,486 drive and call-shape controls 18,441 / 18,221 / 20,561 ms; the worst rate buys 6,666 entries (older line: 16,666 at `dimensions:`'s THEN-1,800). A refused listing costs ~40-60 ms; an admitted one can cost 30 s.
 *  `orientation:` list path: only `>`/`>=` comparisons with a digit are cheap (50 us/entry, 600,000-entry lease; answering 0 rows, while counting them took 46-51 ms, and `orientation:1` ANDed with `>0` also 0; a floor a 40 s cap established and a spelling-specific behaviour). Every other value pays 5,000 us / 6,000 entries. The count path is one 600 us/entry rate per column (25,000-entry lease; 108-210 us `>` count rungs, 420-511 us worst 512; it withholds counts this box answered in the 25,001-88,235 band). The `>` family HAS NEVER ANSWERED A ROW HERE (landscape counted 10,546 in 24,773 and 24,850 ms = 420-422 us). Indexed partners: 738,482 entries on that drive; 3,020,389 there; 738,466 of them on 2026-11-05.
 *  `hard-link-count:` is the cheapest gathered column: count 20 us/entry (750,000-entry lease), list 60 us/entry (500,000-entry lease). */
const PROPERTY_WALK_PRICES: readonly PropertyWalkPrice[] = [
  { match: /^dimensions:$/i, countUs: 1000, listUs: 5000 },
  { match: /^orientation:$/i, countUs: 600, listUs: 50, listOtherUs: 5000 },
  { match: /^hard-?link-?count:$/i, countUs: 20, listUs: 60 },
];

/** The µs/entry pair for one per-entry column; unknown columns use the default pair. */
function propertyWalkRates(term: string, rawTerms: string[] = []): { countUs: number; listUs: number } {
  const row = PROPERTY_WALK_PRICES.find((p) => p.match!.test(term)) ?? PROPERTY_WALK_DEFAULT;
  if (row.listOtherUs === undefined) return { countUs: row.countUs, listUs: row.listUs };
  const cheap = rawTerms.length > 0 && rawTerms.every((t) => /^\s*orientation:\s*>=?\s*\d/i.test(t));
  return { countUs: row.countUs, listUs: cheap ? row.listUs : row.listOtherUs };
}

/** The AND of narrowing partners beside a per-entry value function, or null when not priced (unions and groups are not priced). */
function propertyPartnerJoin(query: string): string | null {
  if (topLevelAlternatives(query).length > 1) return null;
  const partners: string[] = [];
  for (const p of andParts(query)) {
    if (p.kind !== "term") return null;
    if (perEntryTermOf(p.text)) continue;
    if (wholeIndexTerm(p.text) || !narrowingTermText(p.text)) return null;
    partners.push(p.text.trim());
  }
  return partners.length > 0 ? partners.join(" ") : null;
}


/** A term this query can never count here (the date-accessed family), or null. The trigger is the measured place-scoped family; a scarce non-place partner is a known open gap. */
export function unaskableTerm(
  terms: string[],
  kind: "count" | "list",
): { term: string; why: "neverCountable" } | null {
  const hasPlace = terms.some((t) => placeFunction(t));
  for (const t of terms) {
    const core = t.replace(/^[!<\s]+/, "").replace(/[)\s]+$/, "");
    const m = /^([A-Za-z][A-Za-z0-9_-]*):/i.exec(core);
    if (!m || !NEVER_COUNTABLE.test(core)) continue;
    if (kind === "count" || hasPlace)
      return { term: `${m[1].toLowerCase()}:`, why: "neverCountable" };
  }
  return null;
}

/** Why a LIST was refused before it was asked. */
/** The un-indexed families a scan-only account named: one name, or every family the query carries (round 204). */
function scanFamilies(term: string): string[] {
  return term.split(", ");
}

/** One family reads singular; `dc:, content:` - every un-indexed family a query carries - reads plural, and the
 *  count comes from the family list, not from whether the rendered name happens to hold a comma. */
function scanVerb(term: string): string {
  return scanFamilies(term).length > 1 ? "are" : "is";
}

/** Clause naming every un-indexed column when an un-partnered refusal carries more than one. */
function extraColumnsSentence(columns: string[] | undefined, connector: string): string {
  if (!columns || columns.length < 2) return "";
  return connector + "this query carries " + columns.length + " of them ("
    + columns.map((c) => "`" + c + "`").join(" + ")
    + "), so dropping the one named above leaves the other testing every entry";
}

function listNotAskedBody(
  v: { term: string; why?: ScanSkip["why"]; union?: boolean; rows?: number; leaseRows?: number; leaseMs?: number;
    usPerRow?: number; candidateFetch?: number; columns?: string[] },
): string {
  // FETCH SIZE decides: a bounded listing can stop early, a 2,001-row candidate fetch cannot and is refused here.
  if (v.candidateFetch)
    return `${v.term} ${scanVerb(v.term)} not indexed on this box, and ${v.union
      ? "it stands on ONE SIDE of a union, where nothing ANDed onto it restricts the candidates"
      : "nothing indexed narrows the query"}, so this call asked neither -get-result-count nor `
      + "-get-total-size - this is not a timeout. And no candidate list is asked for either: this fetch is not a "
      + "bounded listing that can stop early - it asks " + `${v.candidateFetch.toLocaleString("en-US")} rows. Measured ` 
      + "2026-11-07 on the two shapes this refuses: `content:zip` spent the whole 30 s list leash and answered " 
      + "nothing, and `<ancestor:\"C:\\tmp\" | attributes:h>` spent 24.0 s to reach a candidate-cap refusal - " 
      + "while bounded `-n 5` listings of those SAME terms answered in 4.2 s and 6.3 s, and `everything_search` " 
      + "with a small `limit` still answers them. Put an indexed term beside the scope (`ext:`, an absolute " 
      + "`path:`, a `parent:` or `ancestor:` folder, or a `size:` bound that leaves only the big files) and both "
      + "the count and the candidate list become askable.";
  // The count above is the only query call this answer started; a tail naming "the one es.exe call it waited on" was removed because the -argv version probe can spawn before this guard.
  if (v.why === "propertyWalkWide")
    return `${v.term} is a value Everything has no index for, so listing it tests the entries the rest of this `
      + "query leaves it, and this call counted those entries instead of walking them, "
      + propertyWalkWideSentence(v)
      + " No listing was spawned for this query, and the count above is the only query call this answer "
      + "started.";
  return v.why === "perEntryProperty"
    ? `${v.term} is a value Everything has no index for, so it tests every entry, and nothing in this query `
      + "narrows it, so this listing is refused with the count: unscoped, none of the "
      + `${PER_ENTRY_PROPERTY_SPELLINGS} function spellings this set admits answered a count inside 18-30 s, `
      + "and the shapes that were also silent as bounded `-n 5` listings are `latitude:47`, `width:>100`, "
      + "`artist:`, `comment:`, `page-count:>10`, `date-taken:today` and `channels:>1` - re-measured 2026-11-05, "
      + "where `dimensions:>0`, `width:>100` and `channels:>1` answered nothing unscoped in 25 s, count or "
      + "listing. A shape over this set CAN answer at once when NOTHING carries the value (`orientation:>0` "
      + "returned no rows in under 0.4 s), but an empty answer is not the listing the caller wanted and no count "
      + "exists to tell the two apart in advance, so the set stays refused unscoped"
      + (v.union
        ? ", and on ONE SIDE of a union nothing ANDed elsewhere restricts the candidates (`latitude:47 | *.bin` "
          + "never answered in 20 s)"
        : "")
      + extraColumnsSentence(v.columns, "; ")
      + ". Put a place term beside it (`ancestor:`, `parent:`, an absolute `path:`) or a term that matches few "
      + "files - `latitude:47 ext:mp3` counted 0 in 61 ms because `ext:mp3` is 167 rows, while `ext:png` "
      + "(68,637 rows, round 70's run 2026-11-05) did not rescue it. No search of this query was started and "
      + "nothing was waited on for one."
    : `${v.term} with a place term ANDed onto it never answered here inside 30 s, in every one of the 15 `
      + "shapes measured, while the SAME function with no scope at all filled a bounded listing fast: `da:today` "
      + "answered 5 rows at `limit:5` in 4.9 s, and 2,001 rows at a 2,001-row fetch in 5.1 s. That bare-ask speed "
      + "is density too - the bare ask `da:2026-11-01`, which answered 5 rows in 5.1 s on 2026-11-05, answered "
      + "nothing inside 35 s on 2026-11-07 - so what decides is "
      + "how DENSE the conjunction is, not what kind of term was ANDed on: `da:2026-11-07 !attributes:d` filled "
      + "2,001 rows in 4.2 s and `da:today size:>10mb` in 10.2 s, while `da:today ext:exe`, `da:2026-11-01 "
      + "ext:exe`, `da:2026-11-01 size:>10mb`, `da:2026-11-01 attributes:d` and `da:yesterday ext:txt` each "
      + "walked past 35 s. Density cannot be read off a query and the count that would reveal it is the one this "
      + "call cannot ask, so this refusal fires on the measured place-scoped family and a SCARCE partner that is "
      + "not a place term is a known open gap this body states rather than hides. The listing was skipped "
      + "instead of waiting out the leash: drop the folder term, or ask the same question with `dm:` (indexed: "
      + "`dm:today` counted 19,909 in 411 ms on 2026-11-07). `dc:` is NOT the drop-in this body used to offer beside it: unscoped it "
      + "costs a 30 s list here and a count that answered only at 61.7 s (both 2026-11-07), and it rescues "
      + "nothing until a NARROW indexed term sits beside it (`dc:2026-11-01 ext:exe` counted 97 in 116 ms).";
}

/** On-demand terms the query actually carries, for the timeout steer. */
function onDemandSentence(query: string): string {
  const named = [...new Set(splitQueryTerms(query)
    .map((t) => scanTermOf(t) ?? perEntryTermOf(t))
    .filter((t): t is string => t !== null))];
  // A scarce partner does not rescue the date-accessed family; other families use the place/small-partner tail.
  const daTail = unaskableTerm(splitQueryTerms(query), "count")
    ? "drop it, or ask the same question with `dm:`: no ANDed partner measured here rescues this family. "
    : "drop it, or pair it with a term that matches few files. ";
  // Plural when the query carries several un-indexed families.
  const oneFamily = named.length === 1;
  return named.length === 0
    ? "This query carries no on-demand term this tool can name, so the narrowing above is the only lever. "
    : `This query carries ${named.join(", ")}, ${oneFamily
      ? "a value this index has no entry for: that term, not the narrowing above, is what this call was "
      : "values this index has no entry for: those terms, not the narrowing above, are what this call was "}`
      + "waiting on - " + daTail;
}

export function uncountableScanTerm(
  query: string,
  terms: string[],
  patternIndex = -1,
): ScanSkip | null {
  const unaskable = unaskableTerm(terms, "count");
  if (unaskable) return { term: unaskable.term, union: false, why: unaskable.why };
  const prop = perEntryPropertyAsk(query);
  // `columns` travels: the count body is the half that tells the caller to drop the named term, and the tail naming
  // the unnamed columns can only print if this rebuild keeps the list (round 204 F-204-08).
  if (prop) return { term: prop.term, union: prop.union, why: prop.why, columns: prop.columns };
  const sole = soleScanOnlyTerm(terms);
  if (sole) return { term: sole, union: false };
  const u = unionScanOnlyTerm(query, patternIndex);
  return u ? { term: u, union: true } : null;
}

/**
 * Which question was not asked, and why - one body of text shared by the list header's parenthetical
 * and the count_only answer, so the two shapes cannot drift apart.
 */
/** The priced-walk measurement, shared by the count refusal and the list refusal so the two cannot drift. */
function propertyWalkWideSentence(
  s: { rows?: number; leaseRows?: number; leaseMs?: number; usPerRow?: number; term?: string;
       columns?: string[] },
): string {
  const rows = (s.rows ?? 0).toLocaleString("en-US");
  const lease = (s.leaseRows ?? 0).toLocaleString("en-US");
  // Multi-column prices are the SUM of column rates: name the priced set, not only the dominant column.
  const cols = s.columns ?? [];
  const namedCols = cols.map((c) => "`" + c + "`").join(" + ");
  return `that is ${rows} entries, and \`${s.term ?? "that column"}\` is priced at about `
    + `${(s.usPerRow ?? PROPERTY_WALK_DEFAULT.countUs).toLocaleString("en-US")} microseconds an entry on this `
    + "path - "
    + (cols.length > 1
      ? "the SUM of the " + cols.length + " per-entry columns this query carries (" + namedCols + "), each of "
        + "them priced at the worst rate measured for THAT column, rounded up, because an AND of them can read "
        + "every candidate entry against each. "
      : "the slowest count-path rate measured for ANY term of this family (for a column that has a row of its "
        + "own in the table, the worst rate measured for THAT column, rounded up), not this term's own "
        + "measurement (a term with its own pair of numbers walks faster, and pricing every term at the worst "
        + "rate is what keeps this call from starting a walk that cannot fit). ")
    + "So the number is a conservative bound, not a forecast of this walk. "
    + (cols.length > 1
      ? "The columns named above are what that summed rate prices. "
        + "Everything evaluates the clauses in the order typed and stops at the "
        + "first that fails, so a query whose FIRST clause filters the corpus really does cost less than this sum "
        + "(measured 2026-11-07 over 9,657 `ext:xml`: `width:>100` 1,254 ms, `orientation:landscape` 2,329 ms, "
        + "both together 1,207 ms, because no XML passes `width:` and `orientation:` is never read there) - but "
        + "how many entries survive is not readable without paying another walk, so the bound is the sum. "
      : "")
    + "At that rate "
    + `${lease} entries is more than ${(s.leaseMs ?? 0).toLocaleString("en-US")} ms pays for. `
    + "Measured warm against ONE 9,669-entry "
    + "partner (`ext:xml`, `C:/tmp/esq75/p1.mjs`): on the COUNT path 656-708 ms (68-73 us an entry) for "
    + "`page-count:`, `channels:`, `samplerate:`, `bitdepth:`, `framerate:`, `date-taken:`, `dateprinted:`, "
    + "`title:`, `album:`, `comment:` and `company:`, against 2,242 ms (232 us) for `dimensions:`; on a LISTING, "
    + "4,877-5,256 ms (505-544 us) for those same columns, 8,996-9,007 ms (931 us) for `height:` and 16,863 ms "
    + "(1,744 us) for `dimensions:` - except `orientation:` beside a `>` comparison, which LISTED three corpora - "
    + "9,669 (`ext:xml`), 68,389 (`ext:png`) and 113,674 (`*.dll`) - in 37-50 ms, every one of them answering "
    + "0 rows, while counting them took "
    + "661-58,220 ms. That free listing is the value's doing, not the column's: the SAME `-n 3` listing of "
    + "`orientation:x` over `ext:xml` took 15,504 ms (1,605 us) on 2026-11-07, so only `orientation:` terms whose "
    + "value is a `>` comparison price at 50 us, and every other value of this column prices at 5,000 us - a "
    + "6,000-entry lease. And no `>` comparison has answered a ROW at any size measured here, the largest being "
    + "58,928 `ext:jpg` (where `orientation:1` finds 2 files, both also `landscape`, yet `>0` ANDed with "
    + "`orientation:1` is 0), while `orientation:<1000000` walked past a 55 s cap - so the 50 us price buys a ~50 ms "
    + "zero-row answer on this index, a spelling-specific behaviour whose mechanism is not measured, not a fast "
    + "orientation listing. Its COUNT path does not share that behaviour: 12.3 s for those same 0 rows, which is why "
    + "this column's counts price at 600 us (a 25,000-entry lease) against a worst measured 512 us. At the "
    + "74,767-entry scale the COUNT path took "
    + "6,030-11,556 ms across seven "
    + "columns and a LISTING never answered inside 40 s either time. One column's own rate has moved under the "
    + "guard since that table was written: on 2026-11-07 the same 0-match `ext:css` listing of `dimensions:` cost "
    + "14,470 ms at 08:00 and 30,349 ms at 08:10, so where this column is priced above, the price is the WORST its "
    + "drives produced and not the pleasant one. A FIRST (uncached) walk of a query is "
    + "slower than any of those numbers. Narrow the ANDed terms (a place term bounds the walk to one folder) or "
    + "ask a smaller slice.";
}

function metadataNotAskedBody(skip: ScanSkip): string {
  const { term, union } = skip;
  // `why` decides first; scan-union wording must not override a per-entry refusal.
  if (union && !skip.why) {
    return `${term} is not indexed on this box, and here it stands on ONE SIDE of a union, where nothing `
      + "ANDed onto it restricts the candidates: a term supplied by a single alternative is evaluated across "
      + "the WHOLE INDEX whatever the rest of the query names, so this call asked neither -get-result-count "
      + "nor -get-total-size - this is not a timeout. Measured here on a 20 s leash (AQ is an `ancestor:` folder "
      + "term, and the date below is FIXED so the row does not move with the calendar): `<AQ | dc:2026-11-04>` "
      + "never answered in 22 s, while `dc:2026-11-04 AQ` counted 405 in 65 ms. Move the "
      + "date/attribute/content term out of the alternative, or drop that alternative, to make it countable.";
  }
  if (skip.why === "neverCountable") {
    return `${term} cannot be counted on this box at all, and nothing in this query could make it countable: 15 `
      + "shapes of it were silent on a 30 s leash here - alone, with a 405-entry and a 2,045-entry folder ANDed, "
      + "with `ext:mjs`, with `ext:exe` (the narrowing that rescues `dc:`), with `size:>1kb`, with `dm:>monday`, "
      + "as `!da:today`, inside `<AQ | …>`, as a `|` side, under `sort:name`, as `da:>2026-01-01`, as `da:h`, as "
      + "empty `da:`, and as a folder-scoped listing. What ANSWERED was a fetch that could stop early or a DENSE "
      + "partner: `-n 5 da:today` filled 5 rows in 5,251 ms raw and 4,851 ms through this tool on 2026-11-07, and "
      + "`da:2026-11-07 !attributes:d` filled 2,001 rows in 4.2 s at candidate size. What decides is how DENSE the "
      + "conjunction is, not whether a folder is named - round 196 measured that reversal, and this body used to "
      + "blame the folder. A plain `da:` search still returns rows; this call asked neither "
      + "-get-result-count nor -get-total-size, and that is not a timeout.";
  }
  if (skip.why === "perEntryProperty") {
    return `${term} is a value Everything has no index for, so it has to test every entry to answer for it. `
      + "Measured here on 15-30 s leashes: unscoped, none of these answered `-get-result-count`, and the same "
      + "shapes were silent as bounded `-n 5` listings: `latitude:47`, `longitude:12`, `dateacquired:today`, `width:>100`, `height:>100`, "
      + "`page-count:>10`, `pagecount:>10`, `author:nobody`, `bitrate:>100`, `duration:>10`, `channels:>1`, "
      + "`sample-rate:>10`, `dimensions:>0`, `date-taken:today`, `datetaken:today`, `artist:x`, `title:x`, "
      + "`album:x`, `genre:x`, `comment:x`, `description:x`, `copyright:x`, `company:x`, `dateprinted:today` "
      + "and `hard-link-count:>1` (its own numbers: count silent at 15 s, `-n 5` silent at 25 s, and 83 ms once "
      + "`ancestor:` named the one folder holding a hard-linked pair). Re-measured 2026-11-05 the same way: "
      + "`dimensions:>0`, `width:>100` and `channels:>1` answered neither a count nor a `-n 5` listing in 25 s. "
      + "The one fast case over this set is a shape whose value NO row carries - `orientation:>0` returned zero "
      + "rows in under 0.4 s - and an empty answer is not worth waiting for."
      + (union
        ? " And here it stands on ONE SIDE of a union, where nothing ANDed onto it restricts the candidates: a "
          + "term one alternative supplies is evaluated across the WHOLE INDEX whatever the rest of the query "
          + "names (measured: `latitude:47 | *.bin` never answered in 20 s)."
        : " Nothing else in this query narrows it, so Everything would walk every entry to build this count.")
      + extraColumnsSentence(skip.columns, " And ")
      + " What DOES answer: a place term beside it - `ancestor:`, `parent:`, or an absolute `path:` (0 rows in "
      + "105-616 ms) - or a term that matches FEW files: `latitude:47 ext:mp3` counted 0 in 61 ms because "
      + "`ext:mp3` is only 167 rows, while a broad partner does not rescue it (`ext:mjs` 121,846 "
      + "re-counted 2026-11-07, and `ext:png` 68,637, `*.dll` 113,781 and `size:>1kb` 2,274,644 - those "
      + "three round 70's run, 2026-11-05 - were every "
      + "one silent beside these functions; how "
      + "small is small enough is not measured, so a query that DOES name a partner stays on the normal leash). "
      + "This call asked neither -get-result-count nor -get-total-size - this is not a timeout.";
  }
  if (skip.why === "propertyWalkWide") {
    return `${term} is a value Everything has no index for, so it tests the entries the rest of this query leaves `
      + "it, and this call counted those entries rather than walking them, "
      + propertyWalkWideSentence(skip)
      + " This call asked no count of the query itself and no -get-total-size - this is not a timeout.";
  }
  return `${term} ${scanVerb(term)} not indexed on this box and nothing indexed narrows the query, so this call asked `
    + "neither -get-result-count nor -get-total-size - this is not a timeout. Measured here on a 75 s "
    + "leash, and again on a 25 s one on 2026-11-05: `dc:today` and `content:zip` never answered a count at all, "
    + "while `dc:2026-11-01 ext:exe` - a FIXED date beside an indexed extension, so the row does not move with the "
    // The four narrowers are written BARE here (no backticks), unlike the per-entry bodies, so a check that
    // reads this body for quoted function names sees only the measured shapes - case 156 pins that split.
    + "calendar - counted 97 in 116 ms. Put a NARROW indexed term beside the date/attribute/content "
    + "term (ext: on few files, an absolute path:, a parent: or ancestor: folder, or a size: bound "
    + "that leaves only the big files) and the count answers; a partner that still names millions of "
    + "rows does not - size:>1kb covers most of this index and spent the whole 15 s leash beside "
    + "dc:2026-11-01 (driven 2026-11-06).";
}

/** A `path:` value naming a place (drive root or leading separator), not a bare substring. `<path:"C:/tmp/esq-e2e-fixtures">` answers exactly what `path:"C:/tmp/esq-e2e-fixtures"` answers on its own (2,046 on that day's fixture inventory, 2,224 on 2026-11-06's). */
function absPathValue(rest: string): boolean {
  const v = rest.replace(/^"/, "").replace(/"$/, "");
  return /^[A-Za-z]:[\\/]/.test(v) || /^[\\/]/.test(v);
}
/** True when a prefix/function text names a place: `ancestor:` with a value, `parent:`, or an absolute `path:`. */
function placeFunction(text: string): boolean {
  if (/^ancestor:(?!$)/i.test(text)) return true;
  if (/^parent:/i.test(text)) return true;
  const m = /^path:(.*)$/i.exec(text);
  return m !== null && absPathValue(m[1]);
}
/** Does this join side name a place? Leading `(`, whitespace and `!` are allowed; `placeFunction` decides. */
function joinSideScoped(atom: string): boolean {
  return placeFunction(atom.replace(/^[(\s!]*/, ""));
}
const NEG_HEAD = /^\(*!/;
/** A term that limits WHERE Everything looks: excludes `!`-headed terms and requires the function to start the term. */
function positiveScopeTerm(text: string): boolean {
  return splitQueryTerms(text).some((t) => !NEG_HEAD.test(t) && placeFunction(t.replace(/^[(\s!<]*/, "")));
}


export {
  NEVER_COUNTABLE, NEG_HEAD, PER_ENTRY_PROPERTY_FUNCTIONS, PER_ENTRY_PROPERTY_SPELLINGS,
  PROPERTY_SIDE_RULES, PROPERTY_WALK_DEFAULT, PROPERTY_WALK_PRICES,
  SCAN_SIDE_RULES, absPathValue, andParts, extraColumnsSentence, joinSideScoped,
  listNotAskedBody, metadataNotAskedBody, narrowingTermText, onDemandSentence,
  placeFunction, positiveScopeTerm, propertyPartnerJoin, propertyWalkRates, scanFamilies,
  scanTermOf, scanVerb, unrescuedScanSide, unrescuedSideBy, unindexedTermClause, unindexedTermOf,
  wholeIndexTerm,
};
export type { SideRules };
