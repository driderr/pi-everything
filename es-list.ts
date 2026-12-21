import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EsOutcome } from "./shared";
import {
  CMD_PATH_RESERVE_BYTES, COUNT_TIMEOUT_MS, ES_TIMEOUT_MS, MAX_CANDIDATE_FILES,
  MAX_FETCH, STATUS_VERSION_TIMEOUT_MS, UINT64_MAX_STR, WALK_PRICE_TIMEOUT_MS,
  WIN_CMD_LIMIT_BYTES, commandLineBytes, fmtBytes, parseCountAnswer,
} from "./shared";
import { matchFlagArgs, termArgs, validateSortOrder } from "./params";
import { PER_ENTRY_SORT_COLUMNS, PER_ENTRY_SORT_MAX_ROWS, PER_ENTRY_SORT_MEASURED } from "./params";
import { splitQueryTerms } from "./query-ir";
import type { ScanSkip } from "./query-analysis";
import {
  listNotAskedBody, metadataNotAskedBody, perEntryPropertyAsk, perEntryTermOf,
  propertyPartnerJoin, propertyWalkRates, unaskableTerm, uncountableScanTerm,
} from "./query-analysis";
import { esFailureMessage } from "./notes";

// A `\` before a colon-operator is an escape in Everything; warn on it. The name set mirrors SPACED_FUNCTION_VALUE_RE and keeps the name group captured so the warning can quote it.
export const ESCAPED_OPERATOR_RE =
  /\\((?:descendant-count|volume-label|parent-name|child-count|child-name|descendant|resulttype|childname|ancestor|sibling|attrib|folder|parent|child|regex|file|name|path|size|stem|type|zone|ext|da|dc|dm)):/i;

// es.exe's private command-line parser ignores `\"` escapes, so a quoted function value is mis-split and can answer 0. `-argv` (es >= 1.1.0.37, first argument only) switches to CommandLineToArgvW; older builds reject it, so it is version-gated.
const ES_ARGV_MIN_VERSION = [1, 1, 0, 37];

// A quoted function value containing a space: without `-argv` a PATH-valued function answers a false zero and a NAME-valued one a plausible wrong non-zero. The look-behind class covers functions glued after `<`, `|` or `(`.
export const SPACED_FUNCTION_VALUE_RE =
  /(?:^|[\s<|(!])!?\b(?:descendant-count|volume-label|parent-name|child-count|child-name|descendant|resulttype|childname|ancestor|sibling|attrib|folder|parent|child|regex|file|name|path|size|stem|type|zone|ext|da|dc|dm):"[^"]*\s[^"]*"/i;

// Exported for the suite's gate pins: an unreadable version array never enables `-argv`.
export function parseEsVersion(text: string): number[] | null {
  const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? m.slice(1, 5).map(Number) : null;
}

export function versionAtLeast(v: number[], min: number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

let argvSupport: boolean | null = null;

/**
 * true when es.exe understands `-argv` (>= 1.1.0.37). Probed once per process
 * with a synchronous `-version` call, because the answer is needed on the spawn
 * path itself; a missing, unreadable or UNANSWERING es.exe reads as "no".
 * The probe is bounded on purpose: with no timeout a hung es.exe froze every call
 * that reaches this function (measured 2026-11-04 with a stub es.exe - one
 * everything_status call took 65 s, 60 of them spent right here).
 */
function esSupportsArgv(): boolean {
  if (argvSupport != null) return argvSupport;
  try {
    const r = spawnSync("es.exe", ["-version"], {
      encoding: "utf-8",
      windowsHide: true,
      timeout: STATUS_VERSION_TIMEOUT_MS,
    });
    const v = r.status === 0 ? parseEsVersion(String(r.stdout ?? "")) : null;
    argvSupport = v ? versionAtLeast(v, ES_ARGV_MIN_VERSION) : false;
  } catch {
    argvSupport = false;
  }
  return argvSupport;
}
/** The -argv gate's CURRENT state WITHOUT probing: null = never probed in this process,
 *  true/false = what the spawn path will do. `everything_status` prints this instead of
 *  inferring the gate from its own `-version` probe, which is a SEPARATE call with its own
 *  cache - the two can disagree, and the report must state the gate, not a guess. */
export function argvGateState(): boolean | null {
  return argvSupport;
}


function runEs(
  args: string[],
  signal?: AbortSignal,
  timeoutMs = ES_TIMEOUT_MS,
): Promise<EsOutcome> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("aborted before start"),
        code: null,
        spawnError: new Error("aborted before start"),
        aborted: "beforeStart",
      });
      return;
    }
    const cmdLimit = WIN_CMD_LIMIT_BYTES - CMD_PATH_RESERVE_BYTES;
    const baseBytes = commandLineBytes(args);
    // Count the `-argv` prefix when the gate will prepend it, without probing an argument set that
    // already exceeds the ceiling on its own. The prefix is six bytes: five for the flag plus its separator.
    const useArgv = baseBytes <= cmdLimit && args[0] !== "-version" && esSupportsArgv();
    const cmdBytes = useArgv ? commandLineBytes(["-argv", ...args]) : baseBytes;
    if (cmdBytes > cmdLimit) {
      const err = new Error(`command line of ${cmdBytes} bytes refuses to start`);
      resolve({
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("command line too long"),
        code: null,
        spawnError: err,
        argvTooLong: { bytes: cmdBytes, limit: cmdLimit },
      });
      return;
    }
    // Control switches are refused by NAME here, not merely avoided by the callers: `es -exit`
    // terminates the Everything app itself, and nothing but that app serves the index, so every
    // later call answers `Error 8: Everything IPC not found` (es.exe's own reply, quoted verbatim)
    // until a human restarts it. One hand-rolled probe did exactly that on 2026-11-04 (flag names
    // guessed, index down mid-review). Only the SWITCH REGION is scanned: query terms sit behind the
    // `--` terminator, where an argument is a search for a name and not a switch, so a file literally
    // named `-exit` stays searchable, and so does an expression that merely STARTS with one of these
    // names: behind `-regex` the element that follows it is es.exe's PATTERN, not a switch (measured
    // 2026-11-06 with raw es.exe on C:\tmp\esq82-fix: `-regex -case alpha ancestor:…` answered 0 rows, the
    // pattern having become the text `-case`, where `-case -regex alpha …` answered 2), so that ONE element
    // is exempt below - refusing it denied a caller a legal expression while the same text as an ordinary
    // search answered. The refusal is an outcome, never a throw: an unspawned es.exe is
    // not a broken installation, and esFailureMessage says so in its own arm.
    const dashDash = args.indexOf("--");
    let switchRegion = dashDash === -1 ? args : args.slice(0, dashDash);
    const regexSlot = switchRegion.indexOf("-regex");
    if (regexSlot !== -1) switchRegion = switchRegion.filter((_, i) => i !== regexSlot + 1);
    const forbidden = switchRegion.filter((a) =>
      ["-exit", "-quit", "-restart", "-save-settings", "-save-db"].includes(String(a).toLowerCase()));
    if (forbidden.length) {
      const err = new Error(`refusing to pass ${forbidden.join(", ")} to es.exe: control switches`);
      resolve({
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(String(err)),
        code: null,
        spawnError: err,
        controlSwitches: forbidden,
      });
      return;
    }
    let child;
    try {
      // `-argv` must be the first argument. `-version` is left alone because it
      // is the probe that decides whether `-argv` may be sent at all.
      child = spawn(
        "es.exe",
        useArgv ? ["-argv", ...args] : args,
        { windowsHide: true },
      );
    } catch (err) {
      resolve({
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(String(err)),
        code: null,
        spawnError: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }
    const out: Buffer[] = [];
    const errBuf: Buffer[] = [];
    let settled = false;
    const finish = (r: EsOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(errBuf),
        code: null,
        timedOut: true,
        timeoutMs,
      });
    }, timeoutMs);
    const onAbort = () => {
      child.kill();
      finish({
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(errBuf),
        code: null,
        spawnError: new Error("aborted"),
        aborted: "during",
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errBuf.push(d));
    child.on("error", (err: Error) =>
      finish({
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(errBuf),
        code: null,
        spawnError: err,
      }),
    );
    child.on("close", (code: number | null) =>
      finish({ stdout: Buffer.concat(out), stderr: Buffer.concat(errBuf), code }),
    );
  });
}


/** A per-entry value walk whose partners are too many to test inside this leash, or null when the walk can be
 *  paid for, cannot be priced, or is not a walk at all. The price is ONE indexed count of the ANDed partners
 *  themselves (40-60 ms measured), which is why it is affordable on every such query: the alternative is
 *  spending the 15 s count leash or the 30 s list leash to learn the same fact from a timeout. */
export async function widePropertyWalk(
  query: string,
  matchFlags: string[],
  signal: AbortSignal | undefined,
  kind: "count" | "list",
): Promise<ScanSkip | null> {
  // The kind picks BOTH the budget and the rate, so no caller can pair the count's leash with the listing's rate
  // (or the reverse) and mis-price the walk: asking for a listing costs several times more per entry.
  const leaseMs = kind === "count" ? COUNT_TIMEOUT_MS : ES_TIMEOUT_MS;
  const terms = splitQueryTerms(query);
  // Round 204: EVERY per-entry column the query carries is priced, not the first one typed, because an AND of value
  // functions can read every candidate entry against EACH of them. The guard prices such a walk at the SUM of their
  // rates - an upper bound, never a forecast. Driven 2026-11-07 over a 68,323-entry `ext:png` partner, `width:>100`
  // counted 33,294 rows in 8,060 ms (118 us an entry) and `orientation:landscape ext:png` counted 15,414 in 15,214 ms
  // (223 us); ANDed they counted 13,114 rows in 15,340 ms, past the 15 s a count gets, while the old price - the FIRST
  // per-entry term only, 170 us and an 88,235-entry lease - admitted it. The truth is each clause's rate over the
  // entries its predecessors left: Everything evaluates ANDed clauses in the order typed and stops a clause at the
  // first test that fails, so a filtering first column makes a later one nearly free. Over 9,657 `ext:xml` the same
  // pair cost 1,207 ms against 1,254 ms and 2,329 ms for its halves, and 2,300 ms typed the other way. How many
  // entries survive a clause costs another walk to learn, so the guard prices the worst case and accepts the
  // over-refusal it can make: measured, `width:>100 height:>100 ext:png` is refused on a summed 340 us although that
  // walk answered 32,063 rows in 11,876 ms. The class is every pair whose FIRST clause filters hard - including an
  // `orientation:` spelling from the cheap `>` family ANDed with an ordinary column, which lists in tens of ms alone.
  const priced = [...new Set(terms.map((t) => perEntryTermOf(t)).filter((t): t is string => t !== null))]
    .map((col) => ({ col, ...propertyWalkRates(col, terms.filter((t) => perEntryTermOf(t) === col)) }));
  if (priced.length === 0) return null;
  const rateOf = (p: { countUs: number; listUs: number }) => (kind === "count" ? p.countUs : p.listUs);
  const usPerRow = priced.reduce((s, p) => s + rateOf(p), 0);
  // `term` stays ONE name - every single-column sentence this tool prints reads it that way - and it is the
  // DOMINANT column of the priced set, not the one the caller happened to type first. Rate first, then NAME: two
  // columns can share a rate (`width:` and `height:` both price at the default), and a bare `>` comparison would
  // hand the account to whichever of them the caller typed first. `columns` is ordered by the same rule, so the
  // refusal an AND of value columns prints depends on the SET it prices and not on the order it was typed in.
  const valueTerm = priced.slice().sort((a, b) => rateOf(b) - rateOf(a) || a.col.localeCompare(b.col))[0].col;
  // The rate belongs to the COLUMN, so it is looked up only once the column is known. Measured against one
  // 9,669-entry partner (`C:/tmp/esq75/p1.mjs` 1), twelve columns walk at 68-73 us an entry on a count and
  // 505-544 us on a listing, `height:` listed at 931 us, and `dimensions:` at 232 us / 1,744 us. Folding that
  // worst rate into ONE constant would have refused `latitude:47 *.md` - a 74,767-entry walk this box answers in
  // 6.0 s - to guard against a column seven times slower, so the slow column is priced at its own speed instead.
  // The VALUES decide `orientation:`'s listing rate and the column names have already lost them, so every raw term
  // that resolved to a column travels alongside its name (a cheap value ANDed with an expensive one is expensive).
  if (perEntryPropertyAsk(query) !== null) return null;
  const join = propertyPartnerJoin(query);
  if (join === null) return null;
  const r = await runEs(["-get-result-count", ...termArgs(matchFlags, splitQueryTerms(join))],
    signal, WALK_PRICE_TIMEOUT_MS);
  if (r.spawnError || r.code !== 0) return null;
  const rows = parseCountAnswer(r.stdout.toString("utf-8").trim());
  if (rows === null) return null;
  const leaseRows = Math.floor((leaseMs * 1000) / usPerRow);
  if (rows <= leaseRows) return null;
  return { term: valueTerm, union: false, why: "propertyWalkWide", rows, leaseRows, leaseMs, usPerRow,
    columns: priced.length > 1 ? priced.map((p) => p.col).sort((a, b) => a.localeCompare(b)) : undefined };
}


/** The `-get-total-size` answer kept as (bytes, why-not) instead of bytes-or-null: a blank, an
 *  unparseable reply, a failed call and a timeout are four different facts, and a caller that only
 *  gets null cannot say which one it printed. Round 21 measured the count_only path printing no
 *  size line at all for every one of those shapes, and `Number("") === 0` turning a blank reply
 *  into a confident "0 B (0 bytes)".
 *  `matchCount` decides what the 2^64-1 sentinel means: es.exe answers it for zero-result queries,
 *  so it is 0 bytes only when the count is 0 or unknown. Over a non-zero count the two answers
 *  disagree and no size is printed — a genuine 0-byte total arrives as "0", never as the sentinel
 *  (verified: a folder of three 0-byte files answers "0"). */
export function sizeAnswerOf(
  res: EsOutcome | null,
  matchCount: number | null = null,
): { bytes: number | null; note: string | null } {
  if (!res) return { bytes: null, note: "no -get-total-size call was made" };
  if (res.aborted)
    return { bytes: null, note: "cancelled by the caller before -get-total-size answered" };
  if (res.spawnError)
    return { bytes: null, note: `es.exe could not run: ${res.spawnError.message}` };
  if (res.timedOut)
    return {
      bytes: null,
      note: `es.exe did not answer -get-total-size within ${
        (res.timeoutMs ?? COUNT_TIMEOUT_MS) / 1000
      }s`,
    };
  if (res.code !== 0)
    return {
      bytes: null,
      note: `es.exe failed the size call (${res.stderr.toString("utf-8").trim() || `exit code ${res.code}`})`,
    };
  const raw = res.stdout.toString("utf-8").trim();
  if (raw === UINT64_MAX_STR) {
    if (matchCount === null || matchCount === 0) return { bytes: 0, note: null };
    return {
      bytes: null,
      note: `es.exe answered the zero-result sentinel ${UINT64_MAX_STR} while the count said ${matchCount.toLocaleString("en-US")} row(s) - the two answers disagree, so no size is claimed`,
    };
  }
  if (!/^\d+$/.test(raw))
    return {
      bytes: null,
      note: `es.exe answered ${raw ? `"${raw.slice(0, 40)}"` : "nothing"} to -get-total-size`,
    };
  return { bytes: Number(raw), note: null };
}

/** One size sentence for BOTH everything_search paths. Round 19 fixed the list path's silence and
 *  the count_only path stayed silent; sharing the sentence is what keeps them from drifting again.
 *  Round 54 F-54-6: the sentence names WHICH rows the bytes cover, because the header above it can read
 *  "showing 3" - measured 2026-11-04, a 405-match query with limit 3 answered "total size: 10.7 MB
 *  (11,215,296 bytes)", which is the size of all 405 files, not of the 3 rows on screen. `count` is the
 *  match total when the answer knows it.
 *  Round 187 F-1: that match total counts ROWS, while -get-total-size sums FILE rows only, so the sentence
 *  says "the FILE rows among all N matching rows" - a folder is a row and puts no bytes in the figure. A
 *  folders-only query is the proof: the count answers 633 rows while the byte call returns the zero-result
 *  sentinel (which is the disagreement the unknown-branch sentence reports). */
export function sizeSentence(a: {
  bytes: number | null;
  note: string | null;
  count?: number | null;
  /** The caller's query. With it the sentence can say whether THIS query holds a term that hides a byte
   *  total; without it the sentence only names the terms that would. Round 160 F-160-9. */
  query?: string;
}): string {
  if (a.bytes != null) {
    const over =
      a.count != null
        ? ` of the FILE rows among all ${a.count.toLocaleString("en-US")} matching rows`
        : " of the matching FILE rows";
    return `\ntotal size${over}: ${fmtBytes(a.bytes)} (${a.bytes.toLocaleString("en-US")} bytes)`;
  }
  const scanHere = a.query === undefined
    ? null
    : splitQueryTerms(a.query).find((t) => /(?:^|[^A-Za-z0-9_-])(?:dc|da|attrib|attributes|attribute|content):/i
      .test(t)) ?? null;
  const scanName = scanHere === null ? null : scanHere.slice(0, scanHere.indexOf(":")).toLowerCase();
  // Round 193 F-193-01: the sentinel-disagreement note names its OWN cause, and the query-shaped advice printed
  // beside it contradicted the answer carrying it - the count HAD answered (that IS the disagreement), the
  // "put an indexed term beside it (…, parent:, …)" remedy named a term the query already begins with (driven:
  // `parent:"<dir>" attributes:d` blamed `attributes:` while `parent:` is its first term), and the no-scan arm
  // told the caller to RETRY a call whose answer is the row population, not a transient. Measured on this box:
  // a scanning term does not hide a byte total that exists (`dc:2026-11-01 ext:exe` answered 1.2 GB) and a
  // folders-only match set answers the sentinel every time. So when the note IS the sentinel, say what the
  // sentinel means, and name the scanning term only as the other candidate cause.
  const sentinel = a.note !== null && a.note.includes(UINT64_MAX_STR);
  const why = sentinel
    ? scanName === null
      ? "The byte total is summed over FILE rows only, and nothing among the matched rows is a FILE row, so no "
        + "byte figure exists here: select the files themselves, or drop total_size."
      : "The byte total is summed over FILE rows only: either nothing among the matched rows is a FILE row, or "
        + `the scanning term \`${scanName}:\` defeated the sum the way it can defeat a count. Either way the `
        + "thing to change is the query - select the files themselves, or drop total_size."
    : a.query === undefined
      ? "The scanning terms that hide a count (dc:, da:, attrib:/attributes:, content:, and a per-entry "
        + "property like width: or latitude:) hide the byte total too if the query holds one; narrow the "
        + "query or drop total_size."
      : scanHere !== null
        ? `${scanName}: is a scanning term in this query, and a scanning term hides the byte total the way it `
          + "hides the count; put an indexed term beside it (ext:, path:, parent:, ancestor:) or drop "
          + "total_size."
        : "Nothing in this query holds a term that hides a count, and the byte total is summed from the "
          + "index, so retry the call, or drop total_size.";
  return `\ntotal size: unknown - ${a.note ?? "there is no size answer"} for this query. ${why}`;
}

// Minimal CSV line parser for the es.exe -export-csv fallback (paths with commas
// are double-quoted, "" = literal quote). Joins fields with tabs so downstream
// TSV-shaped handling is unchanged. Exported ONLY so the suite can pin its field
// semantics: this box runs es 1.1.0.37, which never exits 6, so the fallback that
// calls it cannot be reached end-to-end here (see test case 26).
export function csvLineToTabs(line: string): string {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQ = false;
      } else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.join("\t");
}

/** Split a CSV export into records, keeping a newline that sits inside a quoted field. */
export function csvRecords(text: string): string[] {
  const rows: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      cur += ch;
      if (inQ && text[i + 1] === '"') {
        cur += text[i + 1];
        i++;
      } else {
        inQ = !inQ;
      }
      continue;
    }
    if (!inQ && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      rows.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  rows.push(cur);
  return rows;
}

// ---------------------------------------------------------------------------
// ES list fetch — shared by everything_search and everything_grep
// ---------------------------------------------------------------------------

interface EsQueryPrep {
  esQuery: string;
  escapeWarning: string;
}

function prepareEsQuery(query: string): EsQueryPrep {
  const esQuery = query;

  // LLM JSON-escape guard: `\ext:ts` in Everything parses as the literal
  // text "ext:ts" (backslash = escape char) and silently matches nothing.
  // Warn instead of failing silently (verified 2026-09-10: ext:ts -> 228,755;
  // \ext:ts -> 0).
  const escMatch = ESCAPED_OPERATOR_RE.exec(query);
  let warning = escMatch
    ? `Warning: query contains '\\${escMatch[1]}:' — in Everything a backslash escapes the next character, so '${escMatch[1]}:…' was searched as plain text. Remove the backslash to use the operator.\n`
    : "";

  // Quoting is the only way to put a space inside a search-function value, and
  // es.exe's own command-line parser mishandles such a value (issue voidtools/ES
  // #7; see esSupportsArgv). When `-argv` is unavailable that is a FALSE zero,
  // so state it instead of reporting "0 file(s) match" for a folder that is full.
  // The CHEAP test runs first, deliberately: `esSupportsArgv()` spawns a `-version` probe when this process has
  // no memo yet, and four refusal sites decide AFTER prepareEsQuery returns - all four of fetchEsList's `No file
  // list asked for` throws, the 1,500,000-match sort throw among them (round 197 F-197-02 counted them), then
  // execute's column and count refusals. A refusal
  // that says no search of the caller's query was started must not be refutable by the gate's own probe
  // (round 192 F-192-02). A query with no spaced function value now costs one regex test and no spawn.
  if (SPACED_FUNCTION_VALUE_RE.test(query) && !esSupportsArgv()) {
    warning +=
      `Warning: this es.exe did not confirm -argv support (its -version reply here was unusable or older ` +
      `than ${ES_ARGV_MIN_VERSION.join(".")}), so it cannot pass a quoted ` +
      "search-function value: a path containing a space inside `ancestor:`/`parent:`/`path:` returns " +
      "0 even when the files exist, and inside a NAME-valued function (`file:`, `folder:`, `stem:`, " +
      "...) it answers a plausible WRONG non-zero. Upgrade es.exe " +
      "(https://www.voidtools.com/downloads/#cli), or drop the operator and pass the path as one " +
      'quoted term, e.g. "C:\\Program Files\\Git" ext:exe.\n';
  }

  return { esQuery, escapeWarning: warning };
}


interface EsListOptions {
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  matchPath?: boolean;
  diacritics?: boolean;
  sort?: string;
  order?: string;
  fetchCount: number; // rows to fetch (-n)
  offset?: number; // row the caller's window starts at; at/above MAX_FETCH skips the fetch
  detailsMode: boolean; // false → plain path lines; true → TSV/CSV rows
  extraCols: string[];
  totalSize?: boolean; // also fetch -get-total-size in parallel
  signal?: AbortSignal;
}

interface EsListResult {
  esQuery: string;
  escapeWarning: string;
  total: number | null;
  totalSizeBytes: number | null;
  /** Why there is no byte total (timeout / error / unreadable reply / sentinel clash), or null
   *  when totalSizeBytes is the answer. Rendered by sizeSentence(). */
  totalSizeNote: string | null;
  /** Names the scan-only term that made the count and total-size calls pointless (they were not made at
   *  all - see soleScanOnlyTerm), or null when a count was actually asked. */
  countSkippedTerm: ScanSkip | null;
  lines: string[]; // all fetched rows, normalized (slice locally)
  csvFallback: boolean;
}

/**
 * Shared es.exe result pipeline: query terms passed as separate argv entries
 * (es.exe ANDs separate terms server-side; one argument with spaces = phrase),
 * escape-operator warning, temp-file export (-export-txt, or -export-tsv with
 * CSV fallback), parallel result-count + optional total-size, normalized
 * line output.
 */
async function fetchEsList(o: EsListOptions): Promise<EsListResult> {
  const query = o.query.trim();
  if (!query) throw new Error("query must be a non-empty string");
  const { esQuery, escapeWarning } = prepareEsQuery(query);
  const matchFlags = matchFlagArgs(o);
  // Validate the sort/order names here too: pi's schema boundary is bypassed by direct execute() calls, and a property sort reads every match.
  validateSortOrder(o.sort, o.order);
  const sortArgs = o.sort ? ["-sort", `${o.sort}-${o.order ?? "ascending"}`] : [];

  const tmpFile = join(
    tmpdir(),
    `pi-es-${process.pid}-${randomBytes(4).toString("hex")}.${o.detailsMode ? "tsv" : "txt"}`,
  );
  // es.exe creates the export file on every exit path; one cleanup loop removes both temp files, retrying briefly because Windows holds a killed child's handle.
  const csvExportFile = tmpFile.replace(/\.tsv$/, ".csv");
  const dropExportFiles = async () => {
    // Bounded 5 x 25 ms retry for EPERM/EBUSY on the temp files.
    for (let attempt = 0; attempt < 5; attempt++) {
      let busy = false;
      for (const f of [tmpFile, csvExportFile]) {
        try {
          rmSync(f, { force: true });
        } catch (e) {
          const code = (e as NodeJS.ErrnoException | null)?.code;
          if (code === "EPERM" || code === "EBUSY") busy = true;
        }
      }
      if (!busy) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const exportArgs = o.detailsMode
    ? [
        "-full-path-and-name", "-size", "-date-modified",
        "-date-format", "1", "-no-header",
        ...(o.extraCols.length > 0 ? ["-add-columns", o.extraCols.join(";")] : []),
        "-export-tsv", tmpFile,
      ]
    : ["-export-txt", tmpFile];
  const resultArgs = [
    ...exportArgs,
    // Clamp -n to >= 1: `0` answers no rows and a negative value means "no limit".
    "-n", String(Math.max(1, Math.trunc(o.fetchCount) || 1)),
    ...sortArgs,
    ...termArgs(matchFlags, splitQueryTerms(esQuery)),
  ];
  // A sole scan-only query has no count to fetch; skip both metadata calls instead of waiting out the leash.
  const skipCountTerm = uncountableScanTerm(
    esQuery,
    splitQueryTerms(esQuery),
    o.regex ? 0 : -1,
  );

  // Uncountable/unlistable families are refused before spawning es.exe; the rule is "nothing narrows it", not "no place term".
  const unlistable = unaskableTerm(splitQueryTerms(esQuery), "list") ?? perEntryPropertyAsk(esQuery);
  if (unlistable)
    throw new Error(`No file list asked for: ${esQuery}\n${listNotAskedBody(unlistable)}`);
  // Scan-only scopes at candidate-fetch size (2,001 rows) cannot stop early and are refused; bounded search listings keep their answers.
  if (skipCountTerm && !skipCountTerm.why && o.fetchCount > MAX_CANDIDATE_FILES)
    throw new Error(`No file list asked for: ${esQuery}\n`
      + listNotAskedBody({ ...skipCountTerm, candidateFetch: o.fetchCount }));
  const tooWide = await widePropertyWalk(esQuery, matchFlags, o.signal, "list");
  if (tooWide)
    throw new Error(`No file list asked for: ${esQuery}\n${listNotAskedBody(tooWide)}`);
  // The same priced-walk rule runs against the COUNT lease too: a count that cannot fit is skipped before either metadata call, so the skip body can truthfully say no count was asked.
  const countWalkTooWide = skipCountTerm === null
    ? await widePropertyWalk(esQuery, matchFlags, o.signal, "count")
    : null;
  const countSkip = skipCountTerm ?? countWalkTooWide;
  const noCountAsked: EsOutcome = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };

  // A size call is NOT a walk of the files and needs no lease of its own - see the same call in the count_only
  // branch below, where the measurement is written out.
  const totalSizeP = o.totalSize && !countSkip
    ? runEs(["-get-total-size", ...termArgs(matchFlags, splitQueryTerms(esQuery))], o.signal, COUNT_TIMEOUT_MS)
    : null;
  // An offset at or past the fetch ceiling can never hold a row; skip the list fetch but keep count/size in the header.
  const skipList = (o.offset ?? 0) >= MAX_FETCH;
  // Three match-set sorts order every match before returning a page: pre-count and refuse past PER_ENTRY_SORT_MAX_ROWS. The six free sorts keep their parallel count/fetch; the 35-49 ms as es.exe band lives in the extension README.
  const countArgs = ["-get-result-count", ...termArgs(matchFlags, splitQueryTerms(esQuery))];
  let preCount: EsOutcome | null = null;
  if (o.sort !== undefined && PER_ENTRY_SORT_COLUMNS.includes(o.sort) && !skipList && !countSkip) {
    preCount = await runEs(countArgs, o.signal, COUNT_TIMEOUT_MS);
    const sortRows = preCount.code === 0
      ? parseCountAnswer(preCount.stdout.toString("utf-8").trim())
      : null;
    // This body carries only the per-entry band; the free-sort band lives in the extension README.
    if (sortRows !== null && sortRows > PER_ENTRY_SORT_MAX_ROWS) {
      const sortName = o.sort;
      throw new Error(`No file list asked for: ${esQuery}\n`
        + `sort=${sortName} orders every match before it can return a page, and this query holds ` +
        `${sortRows.toLocaleString("en-US")} of them. That sort costs about 12.5-25 microseconds an entry at the ` +
        `sizes measured here, and that rate is a function of the QUERY, not of the row count alone: 324,987 ` +
        `entries took ${PER_ENTRY_SORT_MEASURED[sortName] ?? "4,129-4,339 ms"} (either direction), and on the ` +
        `2026-11-07 drives 1,461,299 took 18.3-18.7 s, 1,059,906 took 14.1-24.2 s and 1,816,088 took 40.3-45.5 s ` +
        `- past the 30 s a list gets - while the whole index never finished in 30 s, so ` +
        `${PER_ENTRY_SORT_MAX_ROWS.toLocaleString("en-US")} ` +
        `entries is the most this tool will order - a policy line, not a measured capacity. Sort by name, path, ` +
        `size, extension, date-modified or ` +
        `date-recently-changed instead - those cost tens of milliseconds whatever the query matches - or drop ` +
        `the sort and page through index order.`);
    }
  }
  const [countRes, resFirst, tsRes] = await Promise.all([
    // A `preCount` is the sort pre-count, already paid for: never discard one that answered.
    preCount === null && countSkip
      ? Promise.resolve<EsOutcome>(noCountAsked)
      : preCount !== null
        ? Promise.resolve<EsOutcome>(preCount)
        : runEs(countArgs, o.signal, COUNT_TIMEOUT_MS),
    skipList
      ? Promise.resolve<EsOutcome>({
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          code: 0,
        })
      : runEs(resultArgs, o.signal),
    totalSizeP ?? Promise.resolve(null),
  ]);

  // -export-tsv is unknown to es.exe from the Everything 1.4 era (exit 6).
  // Fall back to CSV (UTF-8) and convert lines to tab shape.
  let res = resFirst;
  let outFile = tmpFile;
  let csvMode = false;
  if (res.spawnError || res.code !== 0) {
    if (!(o.detailsMode && res.code === 6 && !res.spawnError)) {
      // es writes the export file as it goes, so a call that was aborted, timed out or errored has
      // already left a file (usually empty, sometimes partial) behind by the time it fails here.
      await dropExportFiles();
      throw new Error(esFailureMessage(res, esQuery, o.regex ? 0 : -1));
    }
    csvMode = true;
    outFile = tmpFile.replace(/\.tsv$/, ".csv");
    // Replace the export flag and its path together so the fallback does not search for the old path.
    const csvArgs = [...resultArgs];
    const exportFlagIdx = csvArgs.indexOf("-export-tsv");
    if (exportFlagIdx >= 0) {
      const drop = csvArgs[exportFlagIdx + 1] === tmpFile ? 2 : 1;
      csvArgs.splice(exportFlagIdx, drop, "-export-csv", outFile);
    }
    res = await runEs(csvArgs, o.signal);
    if (res.spawnError || res.code !== 0) {
      await dropExportFiles();
      throw new Error(esFailureMessage(res, esQuery, o.regex ? 0 : -1));
    }
  }

  // Hoisted above the export read because a skipped list fetch still has to report a total.
  const total = (() => {
    if (countRes.spawnError || countRes.code !== 0) return null;
    return parseCountAnswer(countRes.stdout.toString("utf-8"));
  })();
  // Size metadata reports (bytes, why-not); skipped means "not asked", not "did not answer".
  const sizeAns = countSkip
    ? { bytes: null, note: metadataNotAskedBody(countSkip) }
    : sizeAnswerOf(tsRes, total);

  try {
    if (skipList) {
      // A skipped list fetch still reports count and size metadata above.
      return {
        esQuery,
        escapeWarning,
        countSkippedTerm: countSkip,
        total,
        totalSizeBytes: sizeAns.bytes,
        totalSizeNote: sizeAns.note,
        lines: [],
        csvFallback: false,
      };
    }
    if (!existsSync(outFile)) {
      throw new Error(
        "es.exe exited without writing its export file, so nothing was captured. A wedged " +
          "Everything app can look like this: everything_status reports whether the app answers " +
          "es.exe, and nothing about the missing export itself. Retry the call.",
      );
    }
    const raw = readFileSync(outFile, "utf-8");
    const rawLines = csvMode ? csvRecords(raw) : raw.split(/\r?\n/);
    const lines = rawLines
      .map((l) => (csvMode ? csvLineToTabs(l) : l))
      // Keep every character verbatim, including a trailing space in a legal Windows path or a last
      // property value and trailing empty fields. split(/\r?\n/) already consumed the line ending.
      .filter((l) => l.length > 0);
    return {
      esQuery,
      escapeWarning,
      countSkippedTerm: countSkip,
      total,
      totalSizeBytes: sizeAns.bytes,
      totalSizeNote: sizeAns.note,
      lines,
      csvFallback: csvMode,
    };
  } finally {
    await dropExportFiles();
  }
}


export { fetchEsList, prepareEsQuery, runEs };
export type { EsListOptions, EsListResult, EsQueryPrep };
