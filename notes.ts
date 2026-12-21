import type { EsOutcome } from "./shared";
import {
  ES_TIMEOUT_MS, MAX_CANDIDATE_FILES, WIN_CMD_LIMIT_BYTES, agoText, boundedEcho,
  capAnswerNote, capNotesTotal, fmtBytes,
} from "./shared";
import { SORT_COLUMNS, showParamValue } from "./params";
import { groupsIn, queryAtoms, splitQueryTerms, topLevelAlternatives } from "./query-ir";
import type { ScanSkip } from "./query-analysis";
import {
  joinSideScoped, metadataNotAskedBody, onDemandSentence, positiveScopeTerm,
  unaskableTerm, unindexedTermClause,
} from "./query-analysis";

/** Quote names as `"a", "b"`, with a `+N more` suffix past `max`. */
function quotedList(names: readonly string[], max = Infinity): string {
  const shown = names.slice(0, max).map((n) => `"${n}"`).join(", ");
  return max < names.length ? `${shown} +${names.length - max} more` : shown;
}

/** Reply for a folder that exists on disk but has nothing indexed. Exported so the fresh-folder wording can be pinned without racing indexing. `bornMs` is negative when no age clause should print. */
export function folderNotIndexedText(target: string, bornMs: number, indexedZero = false): string {
  const fresh = bornMs >= 0 && bornMs < 15 * 60 * 1000;
  if (indexedZero) {
    // For a folder Everything DID answer 0 bytes for, but whose disk contents contradict that number.
    return `"${target}" is a directory on disk that Everything DOES index, but its indexed total is 0 ` + "bytes, and the folder's own contents contradict that number. The index has not recorded this "
      + "folder's contents yet, or its folder-size entry is lagging, or Options ▸ Indexes ▸ \"Index folder " + "size\" is off in Everything - this tool needs that option. This is NOT a volume-coverage question: "
      + "Everything answered a row for this path." + (fresh ? ` The folder is ${agoText(bornMs)} old, so retry in a moment;` : "") + ` everything_search with ancestor:"${target}" shows what the index holds for it.`;
  }
  return (
    `"${target}" is a directory on disk, but Everything answered nothing for it. ` + (fresh
      ? `It was created ${agoText(bornMs)} ago, so the index may simply not hold it yet: ` + "Everything adds new items within seconds to minutes. Retry in a moment - " +
        `everything_search with ancestor:"${target}" shows what is already indexed. Otherwise: `
      : "") + "either it is outside the indexed volumes (Everything indexes local NTFS drives, not UNC " + 'shares like "\\\\server\\share"), or Options ▸ Indexes ▸ "Index folder size" is off in ' +
    "Everything - this tool needs that option. Run everything_search with root: to list the volumes this " + "index covers; everything_status reports the app, the item count and the index's freshness, not a " + "volume list."
  );
}

/** Folder-size replies es.exe returned successfully but the tool could not use (non-numeric or unbacked zero); exported for wording pins. */
export function folderParseFailureText(target: string, out: string): string {
  return `Could not parse folder size for: ${target} (got: ${out || "empty output"}). ` + "Check the path exists in the index (everything_search can verify it).";
}

export function folderZeroUnbackedText(target: string): string {
  return `"${target}" answered 0 bytes, and it is not a folder that can be read on disk either - ` + `nothing backs that number. Check the spelling with everything_search, or the folder may ` + `have been deleted or renamed.`;
}

/** The witness decision for an index total of 0, given the accounts the handler collected (round 181
 *  F-4: this arithmetic lived inline in an if-chain, so its truth table had no seam and no case). A
 *  count of `null` means that `-get-result-count` call was unusable - spawn error, timeout, or a reply
 *  that is not a bare integer - and it contributes NO evidence, which is what the inline chain did.
 *  The handler calls this TWICE: once with `heavyCount` null (witnesses 1 and 2) and, only if that
 *  answers false, again with the `size:>0` count, so the expensive count is still never asked when a
 *  cheaper witness already decided. Exported ONLY for test/e2e-spaced-path.mjs. */
export function zeroWitness(
  childBytes: number,
  underCount: number | null,
  heavyCount: number | null,
): boolean {
  // 1. a direct child holding bytes makes a recursive total of 0 false whatever the index says.
  if (childBytes > 0) return true;
  if (underCount === null) return false;
  // 2. entries on disk and nothing at all under the folder in the index: it has not caught up.
  if (underCount === 0) return true;
  // 3. rows under the folder that DO carry bytes: the index disagrees with itself.
  return heavyCount !== null && heavyCount > 0;
}

/** Keep the index's 0 and say what it leaves out (round 181 F-1, measured live). A folder whose only
 *  child is a link holds bytes the index will never count - `C:\tmp\esq181\resid` carries 5,000 behind
 *  a junction and answered `0 B (0 bytes, recursive, from index)` with no note of any kind, while
 *  sizing the junction ITSELF prints the full link note, so it is the caller of the parent who reads
 *  "empty". `linkChildren` are BASENAMES from the folder's own listing. */
export function linkChildZeroText(target: string, linkChildren: readonly string[]): string {
  const sep = target.endsWith("\\") ? "" : "\\";
  const one = linkChildren.length === 1;
  const named = quotedList(linkChildren, 5);
  return "\n[everything_folder_size: " + `"${target}" totals 0 in the index, and its own listing holds ` + `${one ? "a LINK child " : "LINK children "}${named}. Everything indexes a link as an empty ` +
    `entry and never traverses it, so whatever sits behind ${one ? "it is" : "them are"} NOT in the ` + `total above - and this is not index lag, it will not change on retry. Size the link itself to get ` +
    `its target's total, e.g. everything_folder_size with path "${target}${sep}${linkChildren[0]}".]`;
}

/** What the link TARGET leg contributes to a live-link answer: the SECOND `-get-folder-size`, a call of
 *  its own whose failure is therefore its own kind (round 174 F-8). Before this split any non-number read
 *  `Everything returned "nothing"`, which hid a 30 s timeout, a call that never started, and es.exe's own
 *  refusal (for a target the index does not hold, `Error 9: No results found.`) behind one wording.
 *  `tStat` is the stored target's own stat: a FILE target gets its size in prose and NO byte key, which is
 *  why `bytes` is null there and the note's own account is the only place that size appears. `leg` is null
 *  exactly in that FILE case - no second call is made. */
export function linkTargetLeg(
  linkTarget: string,
  leg: EsOutcome | null,
  tStat: { size: number; isDirectory(): boolean } | null,
): { part: string; bytes: number | null } {
  if (tStat && !tStat.isDirectory()) {
    return {
      bytes: null,
      part: ` The link resolves to the FILE "${linkTarget}" (${tStat.size.toLocaleString("en-US")} ` + `bytes on disk) - everything_folder_size sizes directories; everything_search with ` + `details:true lists a file's own size.`,
    };
  }
  const raw = leg === null ? "" : leg.stdout.toString("utf-8").trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  const clean = leg !== null && !leg.timedOut && !leg.aborted && !leg.spawnError && leg.code === 0;
  if (clean && Number.isFinite(n)) {
    return {
      bytes: n,
      part: ` The target's own total from the index: ${fmtBytes(n)} ` + `(${n.toLocaleString("en-US")} bytes).`,
    };
  }
  const why = leg === null
    ? "nothing was asked of it"
    : leg.timedOut
      ? `es.exe did not answer about it within the ` + `${Math.round((leg.timeoutMs ?? ES_TIMEOUT_MS) / 1000)}s this call allows`
      : leg.aborted
        ? leg.aborted === "beforeStart"
          ? "the call was cancelled before es.exe was started (Cancelled by the caller)"
          : "the call was cancelled while es.exe was running (Cancelled by the caller)"
        : leg.spawnError
          ? `es.exe could not be started for it (` + `${(leg.spawnError as NodeJS.ErrnoException).code ?? leg.spawnError.message})`
          : leg.code !== 0
            // es.exe's own words, clamped: this is the shape where the target simply is not in the index.
            ? `es.exe refused it: ` + `${leg.stderr.toString("utf-8").trim().replace(/\s+/g, " ").slice(0, 160)}`
            : `Everything returned ${raw ? `"${raw}"` : "nothing"} for "${linkTarget}"`;
  return {
    bytes: null,
    part: ` The target's own size did not answer - ${why} - so the total above describes the link ` + `entry alone.`,
  };
}


// One note, shared by everything_search's zero and everything_grep's zero so the two tools cannot
// drift apart. Measured here: 0 of 3,772,610 indexed paths start with a backslash - the index is the
// USN index of local volumes - so a UNC or \\?\ root can never match, and sending the reader to
// everything_status (which reports healthy) for that shape is a dead end. Round 16 F-16-1.
// The double backslash may also sit right after an opening QUOTE, which is how a scope VALUE is
// spelled - ancestor:"\\server\share" - so the class carries " too (F-122-2, round 122: without it
// the quoted form kept the bare "run everything_status" dead end this note exists to retract).
function backslashRootNote(query: string): string {
  if (!/(^|[ ("|:])\\\\/.test(query)) return "";
  return (
    "\n\nNote: no path in this index starts with a backslash (measured 0 of every entry), so a UNC " + "share (\\\\server\\share) or a \\?\\ device path can never match, whatever the index holds - " +
    "this is not index decay and everything_status will not explain it. Query the volume path " + "instead: E:\\docker, C:\\Users."
  );
}

// Exported so the suite can pin the budget-quoting rule (round 18 F-18-1) through this pure builder
// instead of waiting out a real 15 s count timeout on a load-sensitive term.
/**
 * A timeout on a query that holds a UNION needs its own sentence: a term that only one side of the union
 * supplies is still evaluated across the whole index, so the scopes sitting elsewhere in the query cannot
 * rescue it. Measured again 2026-11-05 on a healthy index: `dc:2026-11-04 ancestor:"…answertrim"` answered 405
 * in 65 ms, while `<ancestor:"…answertrim" | dc:2026-11-04>` and `dc:2026-11-04` alone never answered in 22 s.
 * Round 80 moved this example off `dc:today` on purpose: that population is the calendar's (it read 405 on
 * 2026-11-04, when the fixtures were new, and 0 on 2026-11-05), while a FIXED date beside the same folder keeps
 * answering 405. Telling such a
 * caller to "add ancestor:" is advice the query already satisfies.
 */
/** The regex clause: inside a PATTERN term the grouping characters are pattern grammar, but a `word:` prefix
 *  is still a function, so the count still scans. Empty unless the pattern actually holds a scan-only one. */
function patternScanClause(query: string, patternIndex: number): string {
  if (patternIndex !== 0) return "";
  const pat = splitQueryTerms(query)[0] ?? "";
  if (!/(?:^|[^A-Za-z0-9_-])(?:dc|da|attrib|attributes|attribute|content):/i.test(pat)) return "";
  return (
    "This query is a regex query, so this message does not blame a union: the pattern's own \"<\", \">\" and " + "\"|\" are PATTERN characters, not Everything's grouping or union. A `word:` prefix inside the pattern is " +
    "still a FUNCTION, though - measured again 2026-11-05: `-regex ext:bin` counted 3,541, exactly the plain " + "`ext:bin`, and `-regex dc:2026-11-04` never answered inside 22 s - so a date/attribute/content term written " +
    "inside the pattern makes the count scan the whole index. Put an indexed term AFTER the pattern (es.exe " + "gets it behind `--`), which does restrict it: `-regex dc:2026-11-04` with `ext:bin` behind it counted 57 " + "in 317 ms."
  );
}

function unionTimeoutHint(query: string, patternIndex = -1): string {
  // A regex query hands its FIRST WHITESPACE TERM to es.exe as the pattern, and inside it `|` is regex
  // alternation rather than Everything's union (round 52: `-regex "<ancestor:"…answertrim" |>"` answered
  // 3,777,998 through regex alternation, not group grammar). Taking that pipe for a union told a regex query
  // to "narrow or delete that alternative" - advice about a union the query does not contain.
  let text = query;
  if (patternIndex === 0) {
    const pat = splitQueryTerms(query)[0] ?? "";
    const at = pat === "" ? -1 : query.indexOf(pat);
    text = at < 0 ? "" : `${query.slice(0, at)} ${query.slice(at + pat.length)}`;
  }
  const union = (() => {
    const grouped = /<[^\s][^>]*\|/.test(text);
    if (!grouped && queryAtoms(text).pipes.length === 0) return "";
    return (
      'This query also holds a union: a term that only ONE side of a "|" or of a "<...>" alternative ' + "supplies is evaluated across the WHOLE INDEX even when another term names a folder, so adding a scope " +
      "somewhere else cannot rescue it - narrow or delete that alternative (measured 2026-11-05: " + 'dc:2026-11-04 ancestor:"…answertrim" answered 405 in 65 ms, while ' + '<ancestor:"…answertrim" | dc:2026-11-04> never answered in 22 s). '
    );
  })();
  const clause = patternScanClause(query, patternIndex);
  return union || clause ? `${union}${clause} ` : "";
}

/** The failure text for a call that could not be answered. `callShape` names what `query` CARRIES: a
 *  search query (the default - the timeout arm then names the narrowing functions that would make the
 *  query cheap) or ONE ABSOLUTE PATH (`everything_folder_size`, whose only parameter is a path and which
 *  therefore has no narrowing to name at all, round 174 F-3). */
export function esFailureMessage(
  o: EsOutcome, query: string, patternIndex = -1, callShape: "query" | "path" = "query",
): string {
  if (o.spawnError) {
    const code = (o.spawnError as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return (
        "es.exe not found in PATH. Install the Everything CLI from " + "https://www.voidtools.com/downloads/#cli and add its folder to PATH, " + "then retry. (Fallback until then: use find/grep.)"
      );
    }
    if (o.argvTooLong) {
      return (
        `This call was never started: its arguments would build a command line of about ` + `${o.argvTooLong.bytes.toLocaleString("en-US")} bytes, over the ` +
        `${o.argvTooLong.limit.toLocaleString("en-US")}-byte ceiling this tool enforces. Windows refuses a command ` + `line of ${WIN_CMD_LIMIT_BYTES.toLocaleString("en-US")} characters, and quoting plus backslash escaping make a query ` +
        `longer than it looks, so a shorter one may still be refused by the parameter check. Nothing about the ` + `index can cause this, so everything_status cannot help: split the search into several narrower calls.`
      );
    }
    if (o.controlSwitches) {
      const one = o.controlSwitches.length === 1;
      return (
        `This call was never started: ${o.controlSwitches.join(", ")} ${one ? "is a" : "are"} control ` + `switch${one ? "" : "es"} this tool refuses by name. \`es -exit\` stops the Everything app itself, and ` +
        `nothing else serves the index, so every later call answers es.exe's own \`Error 8: Everything IPC ` + `not found\` until a person starts the app again. Nothing about the index or the executable caused ` +
        `this, so everything_status cannot help, and no retry helps while the switch stays in the arguments. ` + `A search for a file actually NAMED that is never refused: only the arguments before the ` + `\`--\` terminator are checked.`
      );
    }
    if (o.aborted) {
      // Not an installation fault: the CALLER cancelled this call. Both abort shapes used to read
      // "Could not start es.exe: aborted. Run everything_status to diagnose." (measured 2026-11-05
      // through execute(): a signal aborted before the spawn, and one aborted 300 ms into a 4.4 s list
      // fetch), which sent a caller who had just interrupted a search to a health tool whose only answer
      // was that the index is fine.
      return o.aborted === "beforeStart"
        ? "Cancelled by the caller: this call was aborted before es.exe was started, so nothing was searched."
        : "Cancelled by the caller: this call was aborted while es.exe was running, so its child was stopped and no answer was read.";
    }
    // A call that never spawned is not an index question either: no es.exe process ever ran, so
    // nothing the index holds can have caused it. Measured 2026-11-06 with an es.exe copy whose ACL
    // denies read and execute placed first on PATH (the tool spawns bare "es.exe"), driven through
    // execute() on all four es.exe tools: each threw "Could not start es.exe: spawn EPERM. Run
    // everything_status to diagnose.", while the healthy control answered normally. The advice was
    // inverted - everything_status reports the INDEX, which was fine, and says nothing about the one
    // fact that mattered (the file would not start); the report's own third line is what carries a
    // start failure and it was already correct: "es.exe not found in PATH (or not startable)". The
    // argvTooLong arm above and the argument-rejection arm below both already state this rule; this
    // is round 124's F-124-1 correction applied to the one arm that kept the pointer.
    return (
      `Could not start es.exe: ${code ?? o.spawnError.message}. ` + "Nothing about the index can stop es.exe from starting, so everything_status cannot help here: " +
      "the executable itself is the problem - it was found on PATH but would not start. Check its " + "file and folder permissions, and any security software that could be blocking it."
    );
  }
  if (o.timedOut) {
    // Quote the budget this call actually received (counts 15 s, lists 30 s), not the constant.
    const secs = Math.round((o.timeoutMs ?? ES_TIMEOUT_MS) / 1000);
    if (callShape === "path") {
      // A path has no query to narrow or slow term to drop; point at the app and the budget.
      return (
        `es.exe did not answer within the ${secs}s this call ` + "allows. It asked for ONE folder's total, so there is no query to narrow and no slow term to drop: " +
        "the Everything app is what answers es.exe, so run everything_status, then retry the same path - " + `a busy or rebuilding index is the usual cause. Folder was: ${showParamValue(query)}`
      );
    }
    const missingN = missingNarrowingNames(query);
    // Both all-four sentences derive from CAP_NARROWING so the list cannot drift.
    const allN = capNarrowingNames();
    // The all-four advice goes by family: the date-accessed family has no useful narrowing partner.
    const daAsk = unaskableTerm(splitQueryTerms(query), "count");
    const daNarrow = "No narrowing partner rescues this ask: beside a sparse date-accessed term, `ext:ttf`, " + "`ext:exe`, `size:>100mb`, `size:>10mb`, `attributes:d`, `!path:node_modules` and a NON-path `path:` value "
      + "(`path:edg`, `path:program files`) each walked past 35 s at `-n 5`, and a place term this call refuses " + "outright - the date-accessed term itself is what has to go, or the question has to be asked with `dm:`.";
    const narrow = daAsk !== null ? daNarrow :
      missingN.length === CAP_NARROWING.length
        ? `Narrow it: none of ${allN.slice(0, -1).join(", ")}, or ${allN[allN.length - 1]} is in the query ` + "yet."
        : missingN.length > 0
          ? `Narrow it: ${missingN.join(" and ")} ${missingN.length === 1 ? "is" : "are"} the narrowing` + ` function${missingN.length === 1 ? "" : "s"} this query does not apply yet. ` + "The ones it already carries cannot help again."
          : `The query already applies ${allN.slice(0, -1).join(", ")} and ${allN[allN.length - 1]}, so a ` + "fifth function will not " + "save it - tighten a value it has: a deeper ancestor:, a narrower ext:, a larger size: bound.";
    return (
      `es.exe did not answer within the ${secs}s this call allows. ` + `${narrow} ${onDemandSentence(query)}` + `${unionTimeoutHint(query, patternIndex)}` +
      "A timeout does not prove the query is at fault: if one this narrow also times out, run " + "everything_status, because the Everything app - not the index contents - is what answers es.exe. " +
      "On this box dc: (created) and da: (accessed) are not indexed either, so they scan every entry: unscoped " + "they answer only PAST every leash this box offers (`dc:2026-11-01` counted 5,424 in 61.7 s and " +
      "`da:2026-11-01` 43,574 in 63.8 s, both 2026-11-07), and it is the unscoped LISTING of them that times " + "out here; ask the same question with dm: (modified) if a " +
      "modified-date answer will do - re-spelling the un-indexed term cannot make it cheap" + (daAsk !== null
        ? "; for this family no narrowing partner measured here answers inside a leash, so `dm:` is the only " + "rewrite that answers fast (`dm:today` counted 19,909 in 411 ms and listed 5 rows in 44 ms, " + "2026-11-07). "
        : ", and the narrowing named above is the only lever this call has. ") + `Query was: ${query}`
    );
  }
  // es.exe's own messages already end in a period, so appending one printed "No results found.."
  const stderr = o.stderr.toString("utf-8").trim().replace(/\.$/, "");
  if (o.code !== 0) {
    // es.exe's ARGUMENT complaints used to wear the index pointer, which sent the caller to everything_status
    // for a problem only the caller's own arguments can have (measured 2026-11-04 through a direct execute()
    // call: sort "nonsense" answered "es.exe exited with code 4. stderr: Error 4: Unknown sort: nonsense" and
    // then told the caller to check the index state, while the index was fine and answering in 140 ms). pi does
    // NOT validate parameters at runtime - round 82 measured sort "run-count" and sort "bitrate" reaching es.exe
    // through execute() - so this path is reachable, which is why the message has to be true: an es.exe older
    // than the names in that enum reaches it too, and a wrong pointer costs the caller a detour.
    const badSort = /Unknown sort:\s*(\S+)/i.exec(stderr);
    if (/^(?:Error \d+: ?)?(?:Unknown|Invalid|Unrecognized|Unsupported)/i.test(stderr)) {
      return (
        `es.exe rejected an argument this call gave it` + (badSort
            ? `: it does not know the sort column "${badSort[1]}" - this build accepts ` + `${SORT_COLUMNS.join(", ")}`
            : "") + `. Nothing about the index can cause that, so everything_status cannot help: drop the parameter or ` + `use a supported name. es.exe said: ${stderr}.`
      );
    }
    return (
      `es.exe exited with code ${o.code}. ` + (stderr ? `stderr: ${stderr}. ` : "") + "Run everything_status to check the Everything index state."
    );
  }
  // Defensive default, UNREACHABLE by predicate: live call sites gate on spawnError/code/abort first.
  return `es.exe failed unexpectedly for query: ${query}`;
}


// ---------------------------------------------------------------------------
// Search result formatting
// ---------------------------------------------------------------------------

function buildResultText(
  query: string,
  total: number | null,
  offset: number,
  shown: number,
  bodyLines: string[],
  countSkippedTerm: ScanSkip | null,
): string {
  const off = offset > 0 ? ` after offset ${offset}` : "";
  const head =
    total != null
      ? `${total.toLocaleString("en-US")} matching (showing ${shown}${off})`
      : // A count never asked is a different fact from a count that did not answer.
        countSkippedTerm
          ? `showing ${shown}${off} (total unknown: ${metadataNotAskedBody(countSkippedTerm)})`
          : // The count was asked and did not answer: say so instead of printing a bare "showing N".
            `showing ${shown}${off} (total unknown: Everything did not answer the count for this query)` + unindexedTermClause(query)
  return `${head}\nquery: ${boundedEcho(query)}\n${bodyLines.join("\n")}`;
}
// Keep the header honest after a truncation cut: rewrite its "(showing N)" to the
// number of rows that actually survived. Only the head line carries this token, so a
// plain replace is safe; no match = no change.
function relabelShown(text: string, rowsKept: number): string {
  return text
    .replace(/matching \(showing \d+/, `matching (showing ${rowsKept}`)
    .replace(/^showing \d+/m, `showing ${rowsKept}`);
}

/** es.exe answers 0 with exit code 0 for an invalid regex, so a regex zero does not prove the pattern was valid. */
function regexZeroNote(regexUsed: boolean, laterTerms = 0, patternIdx = 0): string {
  if (!regexUsed) return "";
  // The parse hint cannot know which term es.exe treats as the pattern: -regex uses the first whitespace term; a glued regex: term carries its own pattern and position.
  const others = patternIdx + laterTerms;
  const position = patternIdx < 0 || (patternIdx === 0 ? laterTerms <= 0 : others <= 0)
    ? ""
    : patternIdx === 0
      ? `; and only the FIRST term is the pattern here - the ${laterTerms} term${laterTerms === 1 ? "" : "s"} ` + `after it ${laterTerms === 1 ? "is an ordinary search" : "are ordinary searches"}, so an expression `
        + "written after another term is not a pattern"
      : `; and the pattern here is the term that carries \`regex:\` (term ${patternIdx + 1} of ` + `${patternIdx + laterTerms + 1}), not the first - the other ${patternIdx + laterTerms} `
        + `term${patternIdx + laterTerms === 1 ? "" : "s"} ${patternIdx + laterTerms === 1 ? "is" : "are"} ` + "ordinary searches, so an expression written where no pattern was asked for is not a pattern";
  return "\n[everything_search: es.exe answers 0 with exit code 0 for a regular expression it cannot " + "parse, so this zero does not prove the pattern was valid - simplify it or run the same " + "words as a plain query" + position + "]";
}

/**
 * Says so when a property column was requested more than once. es.exe answers each column once and
 * keeps the LAST position it was asked for (measured 2026-11-04: `-add-columns "width;height;width"`
 * exported the height value first), so `execute` de-duplicates the request and this names what was
 * dropped - otherwise the answer carries fewer column fields than the caller sent and says nothing.
 */
function duplicateColumnNote(dropped: string[]): string {
  if (dropped.length === 0) return "";
  const uniq = [...new Set(dropped)];
  const names = quotedList(uniq);
  // The verb agrees with the number of DISTINCT column names listed.
  return `\n[columns: ${names} ${uniq.length > 1 ? "were" : "was"} asked for more than once; ` + "es.exe answers each column once, so this answer carries one field per distinct column]";
}
/** A column blank on every fetched row: distinguish never-populating properties, OLE-only columns, and sparse columns; a blank field is not proof the file lacks a value. */
function blankColumnNote(names: string[], rowCount: number): string {
  if (names.length === 0) return "";
  const listed = quotedList(names);
  return `\n[columns: ${listed} ${names.length > 1 ? "were" : "was"} blank on all ${rowCount} fetched ` + "row(s). That is the install or the file kind, not the files' worth: five properties (date-run, " +
    "date-recently-changed, date-acquired, lens-model, people) answer blank on every row of every kind " + "measured here, four more (word-count, line-count, last-author, slide-count) fill only legacy OLE " +
    "documents (.doc/.xls/.ppt) and nothing else, and others are SPARSE - author and " + "page-count fill on PDFs, author on .doc, latitude only on geotagged images - so a blank field is not " +
    "evidence a file has no value. The `columns` parameter description names the ones that populate; " + "`date-created` is the populated substitute for `date-acquired`]";
}

/** `|` binds tighter than the implicit AND: it joins the two terms it touches, so a scope on one side of a top-level `|` leaks the other side. Parentheses are literal name characters, not grouping. */
/**
 * An atom that carries parentheses: `(x)`, `!(x)`, `((x))`, or a stray `x)`. Nothing groups here - `(` and
 * `)` are ordinary LITERAL name characters (round 49) - so such a term asks for names containing those
 * characters, and in a corpus without them it answers nothing. Measured 2026-11-04 on a folder built to
 * hold them: `plain` = 2 files, `(plain)` = the one named `(plain).txt`, `((plain))` = 0,
 * `<(plain)|open>` = 2. Measured on corpora that lack them: `(ancestor:"A")` = 0 against 405,
 * `ancestor:"A" (aaa-oversized)` = 0 against 4, `(aaa-oversized | *.bin)` = 0 against 3,854. That is why
 * the notes name parentheses as the suspect instead of claiming this answer's size: the same shape is
 * perfectly legitimate for a file named `Q3 (draft)`.
 */
function parenAtom(atom: string): boolean {
  return /^!*\(/.test(atom) || atom.endsWith(")");
}

/** True when the QUERY asks for regex grammar through the in-query `regex:` function - which has to be GLUED
 * to its pattern to be that function at all. Measured 2026-11-05: `regex:(a)nswertrim` answers 1 row where
 * the same text written plainly answers 0 (round 51), while `regex: (a)nswertrim` with a SPACE answers 0 -
 * Everything reads the spaced `regex:` as a function with an EMPTY argument, which matches the WHOLE INDEX
 * (3,779,193 rows), and the next term as a plain name. Calling that spelling a regex query cost a full 15 s
 * leash on `regex: <…answertrim | dc:today>`, a scan-only union the refusal catches the moment patternIndex
 * stops claiming a pattern (round 68 F-68-1). This is also the only regex spelling `everything_grep` can
 * reach - that tool has no `regex` parameter - so a note that tests the flag alone misses it entirely. */
function queryAsksRegex(query: string): boolean {
  return /(^|\s)regex:\S/i.test(query);
}

/** True when the caller asked for a regex query, by flag or by the in-query `regex:` spelling. Every
 * literal-name note has to agree on this one test; a site that re-derives it, or forgets it, ships a
 * false grammar claim into a regex call (round 50 F-50-1; round 52 F-52-3 for the function spelling). */
function regexRequested(params: { regex?: boolean }, query: string): boolean {
  return !!params.regex || queryAsksRegex(query);
}

/** Which term of the query the regular-expression pattern IS. `regex: true` makes the pipeline send
 * `-regex`, whose pattern is the element after it - the first term. The in-query `regex:` spelling carries
 * the pattern inside its OWN term and sends no `-regex` at all (`matchFlagArgs` reads the flag), so every
 * other term there is an ordinary search. -1 when no term can be located as the pattern, which keeps
 * `regexZeroNote` from claiming a position it has not checked (round 191 F-191-1). Tests the term START,
 * so a `regex:` that only appears inside a quoted scope value is not mistaken for a pattern. */
function regexPatternTermIndex(params: { regex?: boolean }, query: string): number {
  if (params.regex) return 0;
  const terms = splitQueryTerms(query);
  for (let i = 0; i < terms.length; i++) if (/^regex:\S/i.test(terms[i])) return i;
  return -1;
}


/** Pipes inside the first whitespace term when that term is handed to `-regex`. */
function patternPipeCount(query: string, patternIndex: number): number {
  if (patternIndex !== 0) return 0;
  return ((splitQueryTerms(query)[0] ?? "").match(/\|/g) ?? []).length;
}


/** First `<...>` group with an empty alternative, or null. Empty alternatives match everything; a `<` glued after a function name is its argument, not a name group. Under `regex: true`, `patternIndex === 0` exempts the pattern term. */
/** Alternatives of one group body, split on top-level `|` (a `>` glued to a word: is a comparator, not a closer). */
function groupBranchTexts(content: string): string[] {
  return topLevelAlternatives(content);
}


function emptyGroupBranch(query: string, patternIndex = -1): string | null {
  for (const g of groupsIn(query, patternIndex)) {
    if (groupBranchTexts(g.body).some((b) => b.trim() === "")) return g.text;
  }
  return null;
}


/** The terms outside the group and its join that bound it; a scope joined directly to the group does not count. */
function boundingTermsOutsideJoin(query: string, group: { text: string; start: number; end: number },
  cached?: { atoms: string[]; pipes: number[] }): string {
  const { atoms, pipes } = cached ?? queryAtoms(query);
  const gi = atoms.indexOf(group.text);
  if (gi === -1) return `${query.slice(0, group.start)} ${query.slice(group.end)}`;
  const exempt = new Set<number>([gi]);
  if (pipes.includes(gi)) exempt.add(gi + 1);
  if (pipes.includes(gi - 1)) exempt.add(gi - 1);
  return atoms.filter((_, k) => !exempt.has(k)).join(" ");
}

/** First group with a filled alternative carrying no positive scoping term, and no bounding positive scope outside; null otherwise. A negated term is an exclusion, not a limit. */
function unscopedGroupBranch(
  query: string,
  patternIndex = -1,
): { branch: string; group: string } | null {
  const scan = queryAtoms(query);
  for (const g of groupsIn(query, patternIndex)) {
    const branches = groupBranchTexts(g.body);
    if (branches.length < 2) continue;
    if (branches.some((b) => b.trim() === "")) continue;
    const bad = branches.find((b) => !positiveScopeTerm(b));
    if (bad === undefined) continue;
    // A positive scope that applies to the whole result bounds every alternative, so the note stands down.
    // A negated one removes rows from the whole index and bounds nothing; so does a term that sits inside
    // the group's own `|` join, because `|` joins only the two terms it touches.
    if (positiveScopeTerm(boundingTermsOutsideJoin(query, g, scan))) continue;
    return { branch: bad.trim(), group: g.text };
  }
  return null;
}

/** Note for an empty group alternative: the group limited nothing; terms outside may still bound the answer. */
function groupBranchNote(query: string, patternIndex = -1): string {
  const grp = emptyGroupBranch(query, patternIndex);
  if (grp === null) return "";
  return `\n[everything_search: the group ${boundedEcho(grp)} has an alternative with NOTHING in it, and an empty ` + `alternative matches EVERY file on the index: the group limited nothing at all, and only the terms ` +
    `OUTSIDE it held this answer down (measured 2026-11-04: <>, <ancestor:"…answertrim" |>, ` + `<ancestor:"…answertrim" | >, <ancestor:"…answertrim"|> and <ancestor:"…answertrim"||*.bin> each answered ` +
    `3,777,996 rows - the whole index - where <ancestor:"…answertrim"> answers 405; and with a term outside, ` + `that term decides instead: ancestor:"…zeroes" <a.dat |> answered 3 rows, every file in the folder, where ` +
    `ancestor:"…zeroes" <a.dat> answers 1, and ancestor:"…answertrim" <*.bin |> answered 405 where ` + `ancestor:"…answertrim" <*.bin> answers 1. Everything closes an unclosed "<" at the end of the query, so ` +
    `<ancestor:"…answertrim" | answered the same whole index. Add the alternative the "|" was supposed to ` + `separate, or delete the "|". (A "<" glued to a function - ext:<bin |> - is a function argument, not a ` +
    `name group, and answers 0 there.)]`;
}

/** Note for a group alternative nothing scopes: each alternative is evaluated independently. */
function unscopedBranchNote(query: string, patternIndex = -1): string {
  const hit = unscopedGroupBranch(query, patternIndex);
  if (hit === null) return "";
  return `\n[everything_search: in the group ${boundedEcho(hit.group)} the alternative ${boundedEcho(hit.branch)} carries no scoping ` +
    `term that LIMITS a search (ancestor:, parent:, or a path: value that IS a path), so NOTHING limits where ` + `that alternative may match: this answer is the UNION of the group's alternatives, not the scope narrowed ` +
    `by each of them. The alternative can still add nothing - <ancestor:"…answertrim" | zzz:dat> answered 405, ` + `the folder alone, because an unknown "zzz:" is plain text to Everything and matches no name - but the ` +
    `grammar never bounded it either (measured 2026-11-05: <ancestor:"…answertrim" | *.bin> answered 4,250 = 405 + 3,846 - 1 ` + `(one .bin file sits in that folder, and the "- 1" is that shared row) and ` +
    `<ancestor:"…answertrim" | ext:bin> answered 3,941 = 405 + 3,537 - 1, where ancestor:"…answertrim" <*.bin> ` + `answers 1 and <*.bin> alone answers 3,846. A leading "!" is an EXCLUSION, not a limit: it removes rows ` +
    `from the whole index instead of bounding one alternative, so it neither counts as scoped here nor excuses ` + `the group when it sits outside - <!plain | *.bin> answered 3,777,598, ` +
    `<ancestor:"…answertrim" | !*.bin> 3,774,179, <ancestor:"…zeroes" | !ancestor:"…answertrim"> 3,777,698, ` + `and !ancestor:"…answertrim" <plain | *.bin> answered 4,267 where the same group with a POSITIVE scope ` +
    `outside answers 1. NAME-valued functions bound no place - childname: and its ALIAS child:, folder:, ` + `name:, parent-name:, stem:, file: - and a bare path: token does not either, because path: is a ` +
    `substring test on the whole path: <ancestor:"…answertrim" | childname:dat> answered 32,272 and ` + `child:dat the same, <ancestor:"…answertrim" | folder:dat> 12,735, ` +
    `<ancestor:"…answertrim" | stem:dat> 80,704 and <ancestor:"…answertrim" | path:dat> 1,995,993, where ` + `<ancestor:"…answertrim" | path:"C:/tmp/esq-e2e-fixtures"> answers exactly what ` +
    `path:"C:/tmp/esq-e2e-fixtures" answers on its own, because that substring set already holds the ` + `folder - the group's other alternative added nothing and bounded nothing. No note when a POSITIVE ` +
    `scoping term is ANDed with the group, because there the group does what ` + `it looks like: ancestor:"…answertrim" <plain | *.bin> answers 1 and ancestor:"…answertrim" <!plain | ` +
    `*.bin> answers 405. A scope that a "|" joins straight to the group is NOT a limit on it, because the ` + `pipe joins only the two terms it touches, so the note still fires: ancestor:"…answertrim" | ` +
    `<plain | *.bin> answered 4,672 = 405 + 4,268 - 1 and <ancestor:"…answertrim" | *.bin> | ` + `<ancestor:"…answertrim" | *.bin> answered 4,250. A scope OUTSIDE that join IS a limit: ` +
    `ancestor:"…answertrim" ext:bin | <plain | *.bin> answers 1 and gets no note. To limit every ` + `alternative, put the scope where Everything ANDs it to the group - outside the group and outside the ` + `join: ` +
    `ancestor:"…answertrim" <plain | *.bin>. (A "<" glued to a function is its argument, and there an empty ` + `alternative matches NOTHING: ext:<bin |> answers 0.)]`;
}
/** The first top-level `|` whose two joined terms carry a scope term on one side only; null if none.
 * `patternIndex` is the atom index a regex query hands the engine as its pattern - 0, because es.exe's
 * `-regex` consumes ONE term and the tool puts that term first. A top-level pipe touching that atom is
 * regex alternation, not Everything's OR, so that pair is exempt; a pipe among the OTHER atoms is not:
 * measured 2026-11-04, `-regex "." -- ancestor:"…answertrim" | *.js` answered 310,464 rows, the same query
 * with no regex at all, so the leak - and this note - are live there. The exemption is by atom INDEX, not
 * by text: `ancestor:"X" ancestor:"X" | *.js` under regex keeps the leak on the second copy, and comparing
 * the joined atom against the pattern's string muted the note (measured through execute(), 2026-11-04). */
function orLeakPair(query: string, patternIndex = -1): { left: string; right: string } | null {
  const { atoms, pipes } = queryAtoms(query);
  // How many pipes live inside the pattern term's own text: those are regex alternation. Everything else is
  // Everything's OR. (splitQueryTerms, not atoms, because the pattern slot is the first WHITESPACE term.)
  const patPipes = patternPipeCount(query, patternIndex);
  for (const p of pipes) {
    const left = atoms[p];
    const right = atoms[p + 1];
    if (left == null || right == null) continue;
    // Only pipes inside the pattern term's OWN text are regex alternation. Exempting by atom index
    // over-fired: the tool puts the first term in the pattern slot whatever it is, and a pipe typed after a
    // scope-shaped first term is a real Everything OR (measured 2026-11-04 through execute(): regex:true with
    // ancestor:"…answertrim" | *.js answered 310,464 rows - the unscaled `.js` side - and said nothing, because
    // that pipe sat at atom index 0, which the index rule called "the pattern's index").
    if (p < patPipes) continue;
    if (joinSideScoped(left) !== joinSideScoped(right)) return { left, right };
  }
  return null;
}

/**
 * es.exe parses a query term that begins with `!` as its NOT operator. Typing the name of a file that
 * really is called `!important.txt` therefore answers the OTHER files in scope and silently omits the
 * one it names: measured 2026-11-04 over a 4-file folder, `!important.txt` returned 3 rows and the named
 * file was not among them, and unscoped the same query answered 3,777,361 matches. Quoting is the remedy
 * and this tool carries double quotes through to Everything (`"!important.txt"` = that one file), so the
 * note states the inversion and the spelling. A quoted term never triggers it - that already IS the
 * literal reading - and an intentional exclusion such as `!path:node_modules` sees the first sentence,
 * which is equally true of it.
 */
function notOperatorNote(terms: string[], query = "", patternIndex = -1): string {
  const bangIdx = terms.findIndex((t) => t.startsWith("!") && t.length > 1);
  if (bangIdx < 0) return "";
  const bang = terms[bangIdx];
  // Round 59 F-59-1: an orphan "|" deletes the term beside its empty side, and when that term IS the bang the
  // exclusion never runs. Every branch below promises an exclusion (or a pattern negation), so this check goes
  // first, once. Measured 2026-11-04: `| !plain ancestor:"…paren49"` answered 4 rows - the same 4 as that query
  // with no `!plain`, where `!plain ancestor:"…paren49"` answers 2 - and the SAME answer also carried the orphan
  // note saying `!plain` "dropped out of the query". The parenthesised branch lies the same way:
  // `| !(plain) ancestor:"…paren49" | *.bin` answered 3,850 where the same query with no leading pipe answers
  // 3,849, and that folder does hold a file named `(plain).txt`. Compared by whitespace term, not by atom, so a
  // dropped `!a|b` is caught for its first atom too.
  const orph = orphanPipeReport(query, patternIndex);
  const bangWasDropped =
    orph != null && orph.dropped.some((d) => d === bang || d.split("|")[0] === bang);
  if (bangWasDropped) {
    return `\n[everything_search: ${boundedEcho(bang)} stood beside the empty side of a "|", so es.exe deleted it from the ` +
      `query BEFORE it could exclude anything: this answer applies NO exclusion for ${boundedEcho(bang.slice(1))} and the ` + `names it would have removed are still in it (measured 2026-11-04: "| !plain ancestor:"…paren49"" answered ` +
      `4 rows, the same 4 as that query with no !plain, where !plain ancestor:"…paren49" answers 2). Delete the ` + `"|" (or add the alternative it was missing) and the exclusion will apply.]`;
  }
  // Under `regex: true` the first whitespace term is the pattern: a leading `!` is inside the pattern and its parentheses are a regex group. Later terms keep literal grammar.
  const argvPattern = splitQueryTerms(query)[0] ?? "";
  const isPattern =
    patternIndex === 0 && argvPattern.startsWith("!") && argvPattern.split("|")[0] === bang;
  // Outside regex mode, parentheses are literal name characters; `!(plain)` is an exclusion only when a name contains those characters.
  if (!isPattern && parenAtom(bang)) {
    return `\n[everything_search: ${boundedEcho(bang)} excludes every file whose name literally contains the text ` + `${boundedEcho(bang.slice(1))} - the parentheses are ordinary name characters, Everything has no grouping operator, ` +
      `and the test is a substring test at any position in the name. Where no name holds that text the ` + `exclusion removes nothing and the rows you meant to drop stay (measured 2026-11-04: ` +
      `ancestor:"…dash48" !(plain) kept all 4 rows of that folder, where ancestor:"…dash48" !plain kept 3; in ` + `a folder that does hold a file named (plain).txt the same query is a working exclusion, 4 rows of 5). ` +
      `Keep the parentheses if you meant a literal "(" in a name; otherwise delete them, or quote the whole ` + `term ("${boundedEcho(bang)}") if the name itself starts with "!"` + (bang.includes("|")
        ? ". Note this atom's \"|\": queryAtoms splits it, so the exclusion covers only " + boundedEcho(bang.slice(1, bang.indexOf("|")) || "(nothing)") + " - the branch right of the \"|\" is a " +
          "separate search whose matches are KEPT (\"|\" joins only the two terms it touches); " + "group with <...> or delete the \"|\" to exclude both" : "") + "`]";
  }
  // A bang term on one side of a top-level `|` excludes nothing from the other side.
  const { atoms, pipes } = queryAtoms(query);
  if (!isPattern && pipes.some((p) => atoms[p] === bang || atoms[p + 1] === bang)) {
    return `\n[everything_search: ${boundedEcho(bang)} sits on one side of a "|", and "|" joins only the two terms it ` + `touches, so every match of the other side is kept and this answer CAN still contain ` +
      `${boundedEcho(bang.slice(1))}. Group the alternatives with <...> so ${boundedEcho(bang)} stands outside the join, or quote the ` + `term ("${boundedEcho(bang)}") if you meant a file name that starts with "!"]`;
  }
  if (isPattern) {
    // Match the sentence to the pattern term's actual characters and name the whole pattern term, not an atom split at its internal `|`.
    const patternTerm = argvPattern;
    const patParen = /[()]/.test(patternTerm);
    const patPipe = patternTerm.includes("|");
    // A later `!` term is a separate ordinary argv term, not pattern text; count atoms past the pattern before looking for it.
    const patAtomCount = 1 + ((splitQueryTerms(query)[0] ?? "").match(/\|/g) ?? []).length;
    const laterIdx = terms.findIndex((t, i) => i >= patAtomCount && t.startsWith("!") && t.length > 1);
    const later = laterIdx >= 0 ? terms[laterIdx] : null;
    const laterInJoin =
      later != null && pipes.some((p) => atoms[p] === later || atoms[p + 1] === later);
    return `\n[everything_search: ${boundedEcho(patternTerm)} is the FIRST term of a regex query, so it is sent to es.exe as the ` + `-regex pattern with a leading !: the ! is Everything's NOT even inside the pattern, so it drops every ` +
      `name the pattern matches, at any position in the name` + (patParen
        ? ` - and the parentheses are a regex GROUP, not text (measured 2026-11-04 in a 4-file folder: the ` + `pattern !(plain) kept 2 rows and dropped both plain.txt and (plain).txt, where the same term written ` +
          `as a later, literal term dropped only (plain).txt and kept 3)`
        : ` (measured 2026-11-04 in a 4-file folder: the pattern !plain kept the 2 rows whose names hold no ` + `"plain" text)`) + (patPipe
        ? `; and the ! is NOT limited to the branch on its right - it covers the whole alternation, so a "|" ` + `here rescues nothing: -regex "!plain|open" kept 1 row of 4 - the one name holding neither text - ` +
          `where !plain alone kept 2 and open alone kept 1`
        : "") + `. Put the pattern first without the !, or move the exclusion after it, if you meant Everything's NOT ` + `operator on literal text.` + (later == null
        ? ""
        : (() => {
          const lead = ` Separate from the pattern, ${boundedEcho(later)} is a LATER term - only the first term is sent to -regex, so ` + `this one is literal text and not part of the pattern`;
          return laterInJoin
            ? `${lead}. It also sits on one side of a "|", and "|" joins only the two terms it touches, so check the count before treating ${boundedEcho(later)} as an exclusion.`
            : `${lead}: it is Everything's NOT and removes every name containing ${boundedEcho(later.slice(1))} from the pattern's matches ` +
              `(measured 2026-11-04 in the same 4-file folder: the pattern !plain kept 2 rows and the same query with !open added kept 1). Where no name holds that text the exclusion removes nothing.`;
        })()) + `]`;
  }
  return `\n[everything_search: ${boundedEcho(bang)} is Everything's NOT operator: this answer EXCLUDES every match of ` +
    `${boundedEcho(bang.slice(1))}, and a match means the text appears ANYWHERE in the name - or, for a function-shaped ` + `target like path:/ancestor:, anywhere in the FULL PATH - not just at the front ` +
    `(measured 2026-11-04: in a 4-file folder !plain dropped plain.txt AND (plain).txt, 2 rows kept). To ` + `search for such a name literally, quote the term: "${boundedEcho(bang)}"]`;
}

function strictFlags(
  params: { regex?: boolean; caseSensitive?: boolean; diacritics?: boolean; wholeWord?: boolean },
  query: string,
): string[] {
  return [params.caseSensitive ? "case_sensitive" : "", params.diacritics ? "diacritics" : "",
    params.wholeWord && !regexRequested(params, query) ? "whole_word" : ""].filter((f) => f !== "");
}

function cappedRegexZero(regexUsed: boolean, query: string, patternIdx: number): string {
  return capAnswerNote(regexZeroNote(regexUsed,
    Math.max(0, splitQueryTerms(query).length - 1 - Math.max(0, patternIdx)), patternIdx));
}

/** Grammar notes shared by both count_only shapes: grammar notes always; zero-only hints only when n === 0; no strict-match note when n === null. */
export function countGrammarNotes(
  params: { regex?: boolean; caseSensitive?: boolean; diacritics?: boolean; wholeWord?: boolean },
  query: string,
  n: number | null,
): string {
  const patternIndex = params.regex ? 0 : -1;
  // Each note is capped and the set is capped: count_only has no row budget and no truncation pass.
  const groupNote = groupBranchNote(query, patternIndex);
  const notes =
    // Grammar atoms, not argv tokens: a `<...>` group is one atom, so a bang inside a group is not a top-level term.
    capAnswerNote(notOperatorNote(queryAtoms(query).atoms, query, patternIndex)) + capAnswerNote(orScopeNote(query, patternIndex)) + capAnswerNote(groupNote) +
    (groupNote === "" ? capAnswerNote(unscopedBranchNote(query, patternIndex)) : "");
  if (n !== 0) return capNotesTotal(notes);
  const patIdx = regexPatternTermIndex(params, query);
  return capNotesTotal(
    notes +
    // A zero drawn with a strict-matching switch set names the switch on the count shape too.
    capAnswerNote(strictMatchZeroNote(strictFlags(params, query))) + cappedRegexZero(regexRequested(params, query), query, patIdx) + capAnswerNote(backslashRootNote(query)) +
    (regexRequested(params, query) ? "" : capAnswerNote(parenZeroNote(query))),
  );
}

/**
 * The orphan-`|` drops, computed once so every caller tells the same story. es.exe drops the term beside the
 * empty side - the term BEFORE a trailing pipe, the term AFTER a leading one - and a drop can ORPHAN THE NEXT
 * PIPE, which drops another term: `| ancestor:"…answertrim" | *.bin` lost BOTH terms and answered 3,777,897
 * rows (the entire index) where the same query with no leading pipe answers 4,250; and
 * `| ancestor:"…" | *.bin *.js | *.txt` lost TWO and answered 345,373, which is exactly `*.js | *.txt`, because
 * the third pipe still had a term on each side and the cascade stopped there (all measured 2026-11-04). A pipe
 * with no atom to its left is never pushed into `pipes`, so a leading orphan is detected from the query text
 * and re-added to the sequence walked here. Returns null when no pipe is orphaned - which is different from an
 * orphan that deleted nothing: a lone `|` deletes no term and still answers the entire index.
 */
export function orphanPipeReport(
  query: string,
  patternIndex = -1,
): {
  dropped: string[];
  dropPhrase: string;
  laterDrops: string;
  survivors: string[];
  rest: string;
  liveJoin: boolean;
  leading: boolean;
  lonePipe: boolean;
} | null {
  const { atoms, pipes } = queryAtoms(query);
  // How many pipes live INSIDE the pattern term's own text: under `regex: true` the tool sends the first
  // WHITESPACE term to es.exe as the pattern, so the pipes inside that string are regex alternation and are
  // exempt, while a pipe after it is a separate argv term and a real Everything OR (measured 2026-11-04:
  // `*.js |` with regex:true answered 3,777,826 rows - the whole index - silently, because an exemption by
  // atom index treated that trailing pipe as part of the pattern).
  const patPipes = patternPipeCount(query, patternIndex);
  const leading = patPipes === 0 && /^\s*\|/.test(query) && atoms.length > 0;
  const lonePipe = /^\s*\|\s*$/.test(query);
  const hasTrailing = pipes.some((p) => atoms[p] != null && atoms[p + 1] == null && p >= patPipes);
  if (!leading && !lonePipe && !hasTrailing) return null;
  const seq: Array<{ term?: string; pipe?: boolean; inert?: boolean }> = [];
  if (leading) seq.push({ pipe: true });
  atoms.forEach((a, i) => {
    seq.push({ term: a });
    if (i >= patPipes && pipes.includes(i)) seq.push({ pipe: true });
  });
  // Leftmost orphaned pipe first. A min-heap of pipe indices pops the smallest pending index
  // (O(n log n) rather than one full scan per cascade pass), and a drop re-queues only the pipes
  // adjacent to the removed term, so even a thousand-pipe cascade is bounded.
  const dropped: string[] = [];
  const heap: number[] = [];
  const pushHeap = (v: number) => {
    heap.push(v);
    let k = heap.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heap[p] <= heap[k]) break;
      [heap[p], heap[k]] = [heap[k], heap[p]];
      k = p;
    }
  };
  const popHeap = () => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1;
        if (l >= heap.length) break;
        const r = l + 1;
        const m = r < heap.length && heap[r] < heap[l] ? r : l;
        if (heap[k] <= heap[m]) break;
        [heap[k], heap[m]] = [heap[m], heap[k]];
        k = m;
      }
    }
    return top;
  };
  for (let i = 0; i < seq.length; i++) if (seq[i].pipe && !seq[i].inert) pushHeap(i);
  while (heap.length > 0) {
    const i = popHeap();
    const e = seq[i];
    if (!e || !e.pipe || e.inert) continue;
    const hasL = i > 0 && seq[i - 1].term != null;
    const hasR = i + 1 < seq.length && seq[i + 1].term != null;
    if (hasL && hasR) continue;
    if (!hasL && !hasR) {
      e.inert = true;
      continue;
    }
    const vi = hasL ? i - 1 : i + 1;
    dropped.push(seq[vi].term!);
    seq[vi] = {};
    e.inert = true;
    for (const ni of [vi - 1, vi + 1]) {
      if (ni >= 0 && ni < seq.length && seq[ni].pipe && !seq[ni].inert) pushHeap(ni);
    }
  }
  const survivors = seq.filter((e) => e.term != null).map((e) => e.term!);
  // Render what actually runs WITH ITS OWN SEPARATORS: two survivors still joined by a live pipe are a union,
  // and joining them with a space would describe an AND (measured 2026-11-04: `| ancestor:"…answertrim" *.js
  // | *.bin` answered 314,309 - the same as `*.js | *.bin` - while an AND of the two names matches nothing).
  // A `<...>` group renders as its own single term, because queryAtoms never pushes a pipe inside a group.
  const parts: string[] = [];
  let liveJoin = false;
  for (let i = 0; i < seq.length; i++) {
    const e = seq[i];
    if (e.term != null) {
      parts.push(e.term);
    } else if (e.pipe && !e.inert) {
      parts.push("|");
      if (i > 0 && seq[i - 1].term != null && i + 1 < seq.length && seq[i + 1].term != null) {
        liveJoin = true;
      }
    }
  }
  return {
    dropped,
    dropPhrase: nameList(dropped),
    laterDrops: nameList(dropped.slice(1)),
    survivors,
    rest: parts.join(" "),
    liveJoin,
    leading,
    lonePipe,
  };
}

/** `a`, `b` and `c`. A term typed twice is named once as `a (both copies)`: naming it twice reads as two
 * different deletions (shape: `| ancestor:"…answertrim" | ancestor:"…" | *.bin`). */
function nameList(names: string[]): string {
  const seen = new Map<string, number>();
  for (const nm of names) seen.set(nm, (seen.get(nm) ?? 0) + 1);
  const parts = [...seen.entries()].map(([nm, k]) =>
    k === 2 ? `${nm} (both copies)` : k > 2 ? `${nm} (${k} copies)` : nm,
  );
  if (parts.length === 0) return "the term beside the empty side";
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(", ")}${parts.length > 2 ? "," : ""} and ${parts[parts.length - 1]}`;
}

/**
 * The same drop fact for everything_grep's refusals, which are about FILES. Returns "" when nothing was
 * deleted, so a refusal that has nothing to do with an orphan `|` keeps its own wording.
 */
export function orphanDropSentence(query: string, bounded = true): string {
  const rep = orphanPipeReport(query);
  if (!rep || rep.dropped.length === 0) return "";
  const dropText = bounded ? boundedEcho(rep.dropPhrase) : rep.dropPhrase;
  const restText = bounded ? boundedEcho(rep.rest) : rep.rest;
  return (
    `this query has a "|" with nothing on one side of it, so es.exe deleted ${dropText} before it ` + (rep.survivors.length === 0
      ? `selected anything - that left NO search term at all, so the file set is the ENTIRE INDEX.`
      : `selected any files - the query that actually ran was ${restText}.`)
  );
}

// Candidate-cap advice lists only narrowing functions the query does not already apply; when all four apply it asks for a tighter value. Exported for the suite's called-value pins.
export const CAP_NARROWING: Array<{ name: string; prefix: string }> = [
  { name: "ext:", prefix: "ext" },
  { name: "ancestor:", prefix: "ancestor" },
  { name: "size:", prefix: "size" },
  { name: "!path:", prefix: "path" },
];

/** The four narrowing names in CAP_NARROWING order; every shipped sentence that lists them uses this. */
function capNarrowingNames(): string[] {
  return CAP_NARROWING.map((f) => f.name);
}

/** Figure and label a candidate-cap refusal can quote: file count when known, row count when the folder probe failed, fetch floor when neither count answered. */
export function capRefusalFigure(fileRows: number | null, listTotal: number | null): string {
  if (fileRows != null) return `${fileRows.toLocaleString("en-US")} files`;
  if (listTotal != null)
    // Parenthetical because callers append `, over the <cap>-file cap.` to this string.
    return `${listTotal.toLocaleString("en-US")} rows (the folder count for this query did not answer, and ` + "folder rows are not charged against this cap, so the file count may be lower)";
  // With neither count this is a fetch floor, never a claimed file population.
  const fetchCeiling = (MAX_CANDIDATE_FILES + 1).toLocaleString("en-US");
  return `at least ${fetchCeiling} rows (this answer's row fetch stops at that ceiling, so the figure is a ` + "fetch floor and not a count, no count answered for this query, and a row figure holds folder rows this "
    + "cap does not charge - so no file count exists anywhere in this call)";
}

/** Narrowing functions in CAP_NARROWING that the query does not already apply; quoted terms are names, not functions. */
function missingNarrowingNames(query: string): string[] {
  const carried = new Set<string>();
  for (const raw of splitQueryTerms(query)) {
    const term = raw.replace(/^[(!<\s]+/, "");
    if (!term || term.startsWith("\"")) continue;
    // A positive `path:` is not the `!path:` narrowing this table offers.
    const neg = /^[(!<\s]*!/.test(raw);
    const head = term.slice(0, term.indexOf(":") + 1).toLowerCase();
    for (const f of CAP_NARROWING)
      if (head === `${f.prefix}:` && (f.name !== "!path:" || neg)) carried.add(f.name);
  }
  return CAP_NARROWING.map((f) => f.name).filter((n) => !carried.has(n));
}

export function narrowTheQueryAdvice(query: string): string {
  const missing = missingNarrowingNames(query);
  if (missing.length === CAP_NARROWING.length) {
    return `Narrow the query (${capNarrowingNames().join(", ")}).`;
  }
  if (missing.length > 0) {
    return `Narrow the query further (${missing.join(", ")} - the query does not use them yet).`;
  }
  return (
    "The query already applies every narrowing this list offers - tighten a value it already has: a deeper " + "ancestor:, a narrower ext:, or a larger size: bound."
  );
}

/** `|` hazard: a scope on one side of a top-level join leaks the other side. A `<...>` group counts as one term; parentheses are literal characters; pipes inside quotes, groups or escapes are not top-level. */
// Exported for the suite's lone-`|` wording pin.
export function orScopeNote(query: string, patternIndex = -1): string {
  const { atoms, pipes } = queryAtoms(query);
  // The orphan drops run FIRST and decide which join to talk about: a join whose terms were deleted is not
  // this query's join any more. Asking orLeakPair about the ORIGINAL text made the note explain `|` for a term
  // es.exe had already removed - `| ancestor:"…answertrim" | *.bin` was told "so *.bin is not limited by the
  // term it is joined to" for a query whose effective search was EMPTY, and
  // `| ancestor:"…answertrim" | *.bin *.js` got the same sentence about `*.bin` while its answer (310,463) was
  // every `.js` on the index (measured 2026-11-04). After a drop the leak pair is recomputed from what survives;
  // with no live join left, the orphan branches below describe the survivors instead.
  const orphan = orphanPipeReport(query, patternIndex);
  const dropped: string[] = orphan?.dropped ?? [];
  const survivors: string[] = orphan?.survivors ?? [];
  const rest = orphan?.rest ?? "";
  const leading = orphan?.leading ?? false;
  const lonePipe = orphan?.lonePipe ?? false;
  const gone = orphan?.dropPhrase ?? "the term beside the empty side";
  const firstDrop = boundedEcho(dropped[0] ?? gone);
  const leak = orLeakPair(
    dropped.length > 0 ? rest : query,
    dropped.length > 0 ? -1 : patternIndex,
  );
  if (leak) {
    const scopedSide = joinSideScoped(leak.left) ? leak.left : leak.right;
    const unscoped = joinSideScoped(leak.left) ? leak.right : leak.left;
    // A parenthesised scope atom contributes NOTHING to the query, so the answer is not merely unscoped on
    // one side - the scope is absent from the whole result. Measured 2026-11-04: (ancestor:"…") = 0 rows
    // against 405 unparenthesised, and (ancestor:"…") | *.bin = 3,846 = the entire index-wide .bin set,
    // where the same query with no parentheses answered 4,250.
    const parenGlued = parenAtom(scopedSide);
    return `\n[everything_search: "|" joins ONLY the two terms it touches and every other term applies to ` + `the whole result, so ${boundedEcho(unscoped)} is not limited by the term it is joined to. Nothing inside the join ` +
      `bounds it either; whether the ANSWER comes back index-wide depends on the terms OUTSIDE the join, ` + `which do apply to the whole result (measured 2026-11-07: ` + `ancestor:"C:\\tmp\\esq-e2e-fixtures\\answertrim" | *.js ` +
      `answered 321,245 rows, while ancestor:"…answertrim" *.js | *.bin - one scope outside the join - ` + `answered 405, and a duplicated scope did the same: ancestor:"…answertrim" ancestor:"…answertrim" | ` +
      `*.js = 405), so a small count is not evidence that the join was scoped correctly. Move the ` + `scope term out of the join by grouping the alternatives with <...> and NO parentheses: ` +
      `ancestor:"C:\\proj" <*.js | *.bin> = 405. Parentheses are literal name characters here, so <(A | B)> ` + `asks for names holding "(A" or "B)" and answers 0 where the same group written without them answers 39,693.` + (parenGlued
        ? ` And the scope term in this query is itself wrapped in parentheses, which Everything matches as ` + `literal name characters, so it scopes nothing at all: (ancestor:"…answertrim") answered 0 rows ` + `where the same term on ` +
          `its own answered 405, and (ancestor:"…answertrim") | *.bin answered 3,846 - every .bin file in ` + `the index, not the scoped ones. Delete the parentheses; group alternatives with <...> instead.`
        : "") +
      // No measurement of this clause's own: the numbers that used to sit here were measured on a DIFFERENT
      // query than the one being described, and contradicted the example above it in the same note (that note
      // said `ancestor:"…" *.js | *.bin` = 405 while this clause said the same text = 404).
      (dropped.length > 0
        ? ` And this query ALSO has a "|" with nothing on one side of it, so es.exe deleted ` + `${boundedEcho(gone)} before the join ran` + (dropped.length > 1
            ? " (the first drop left the next pipe with an empty side too, and so on)"
            : "") + `. The join that actually ran is ${boundedEcho(rest)}. Delete the "|" or add the term it was missing.`
        : "") + `]`;
  }
  if (dropped.length > 0 || lonePipe) {
      // Round 152 F-3: a LONE `|` deletes NOTHING (this function's own doc says so) - the no-survivor
      // sentence must not claim a drop, must not name the placeholder term, and must not imply the
      // query once limited something.
      if (lonePipe && dropped.length === 0) {
        return `\n[everything_search: this query held nothing but the "|" itself, so it had NO search ` + `term at all - nothing was deleted, nothing limited this answer, and it answered the ENTIRE ` +
          `INDEX (measured 2026-11-04: an empty query answers 3,777,826; orphan pipes also CASCADE - ` + `"| ancestor:"…answertrim" | *.bin" lost BOTH terms and answered 3,777,897 where the same ` +
          `query with no leading pipe answers 4,250). Nothing in this answer is scoped - delete the ` + `"|" or add the terms it needs.]`;
    }
    // Round 190 F-3: every caller-term insertion in this function goes through boundedEcho, which is what the
    // MAX_ECHO_BYTES rule and the MAX_NOTE_BYTES comment ("boundedEcho at every insertion site") both claim.
    // These arms used to interpolate the dropped term, the survivor REST and the cascade list RAW, so one
    // oversized term pushed THIS note past MAX_NOTE_BYTES and capAnswerNote cut its TAIL - the measured
    // evidence and the delete-the-pipe advice - which is the F-120-6 failure. Values inside the echo cap come
    // back byte for byte, so cases 91/93/94/184's byte-exact note pins still hold.
    if (survivors.length === 0) {
      return `\n[everything_search: this query has a "|" with nothing on one side of it, so es.exe dropped ` + `${boundedEcho(gone)} - and that left NO search term in the query at all, so nothing limited it any more and it ` +
        `answered the ENTIRE INDEX (measured 2026-11-04: ancestor:"…answertrim" | answered 3,777,826 rows ` + `where the same query with no pipe answered 405, and a leading "| *.js" answered 3,777,826 where *.js ` +
        `alone answered 310,463; orphan pipes also CASCADE - "| ancestor:"…answertrim" | *.bin" lost BOTH ` + `terms and answered 3,777,897 where the same query with no leading pipe answers 4,250; and an empty ` +
        `query answers 3,777,826). Nothing in this answer is scoped - delete the "|" or add the term it was ` + `missing.]`;
    }
    if (survivors.some((a) => joinSideScoped(a))) {
      if (leading) {
        return `\n[everything_search: this query STARTS with "|", so ` + `${firstDrop} has nothing on the pipe's left side and dropped out of the query` + (dropped.length > 1
            ? `, which left the next pipe with an empty side too, so ${boundedEcho(orphan?.laterDrops ?? "")} went next`
            : "") + ` while the rest ran (${boundedEcho(rest)}). Add the missing alternative or delete the "|"]`;
      }
      // Only the term beside the VISIBLE empty side may be named as the one the trailing pipe took: a second
      // term went because the first drop orphaned another pipe (measured 2026-11-04:
      // `ancestor:"…answertrim" ext:bin | *.js |` = 405, and the pipe at the end sits after `*.js` alone).
      return `\n[everything_search: the "|" after ${firstDrop} has nothing after it. "|" joins only ` + `two terms, so ${firstDrop} dropped out of the query` + (dropped.length > 1
          ? `, which left the pipe before it with an empty side too, so ${boundedEcho(orphan?.laterDrops ?? "")} went next`
          : "") + ` and only ${boundedEcho(rest)} ran (measured: ancestor:"…answertrim" *.js | answered 405 rows - the whole folder - ` + `where ancestor:"…answertrim" *.js answers 404). Add the missing alternative or delete the "|"]`;
    }
    // Something did survive the drop, so this answer is NOT the whole index - it is the surviving terms run
    // WITHOUT the dropped one, which is exactly the case the round-55 wording got wrong: measured 2026-11-04,
    // a leading "| ancestor:"…answertrim" *.js" answered 310,463 rows (every `.js` on the index, because the
    // scope dropped out) where `ancestor:"…answertrim" *.js` answers 404; the mirror image
    // "| *.js ancestor:"…answertrim"" drops `*.js` instead and answers 405.
    return `\n[everything_search: this query has a "|" with nothing on one side of it, so es.exe dropped ` +
      `${boundedEcho(gone)}${dropped.length > 1 ? " - the first drop left the next pipe with an empty side too" : " - the term beside the empty side"} ` +
      `- and the REST of the query ran without ${dropped.length > 1 ? "them" : "it"}. The answer is ` + `therefore every match of ${boundedEcho(rest)} across the WHOLE INDEX, not the subset the dropped term` +
      `${dropped.length > 1 ? "s" : ""} would have limited` + `${orphan?.liveJoin ? " (that REST is itself a join, so neither side of it limits the other)" : ""}. ` +
      `(measured 2026-11-04: a leading "| ancestor:"…answertrim" *.js" answered 310,463 rows - every .js on ` + `the index - where ancestor:"…answertrim" *.js answers 404, and the mirror image "| *.js ` +
      `ancestor:"…answertrim"" dropped *.js and answered 405). Delete the "|" or add the term it was missing.]`;
  }
  // No one-sided scope leak, but a paren-carrying atom on either side of a top-level join usually matches
  // no name at all (the parentheses are literal), so the answer is narrower than the query typed and
  // orLeakPair cannot see it: both joined atoms carry a scope here. Measured 2026-11-04:
  // (ancestor:"…answertrim") | ancestor:"…join46" = 2 rows where the same query unwrapped = 407, and
  // ancestor:"…answertrim" | (ancestor:"…join46") = 405. The wording states the rule and the check rather
  // than asserting this answer's size, because a file name CAN legitimately contain parentheses.
  const patPipes = patternPipeCount(query, patternIndex);
  for (const p of pipes) {
    if (p < patPipes) continue;
    const wrapped = [atoms[p], atoms[p + 1]].find(
      (a, k) => a != null && !(patternIndex === 0 && p + k <= patPipes)
        && parenAtom(a) && !/^regex:\S/i.test(a));
    if (wrapped != null) {
      return `\n[everything_search: "|" joins ONLY the two terms it touches, and ${boundedEcho(wrapped)} contains ` + `parentheses, which Everything matches as ordinary name characters - there is no grouping ` +
        `operator. If no file name holds that text this side of the join contributed nothing, so the ` + `answer is smaller than the query asks for (measured: (ancestor:"…answertrim") | ` +
        `ancestor:"…join46" answered 2 rows where the same query with no parentheses answered 407, the ` + `union of folders of 405 and 2; and in a folder holding a file named (plain).txt the term ` +
        `(plain) really does match it). Delete the parentheses unless you meant a literal "(" in a name; ` + `group alternatives with <...>]`;
    }
  }
  return "";
}

/** Zero-answer hint for parentheses in search text: parentheses are literal name characters here, not grouping. Quoted values and regex queries do not trigger it. */
/** True when some term carries a parenthesis in its unquoted search text; quoted path values and unterminated quotes are excluded. */
function queryHasSearchParen(query: string): boolean {
  return splitQueryTerms(query).some((t) => /[()]/.test(t.replace(/"[^"]*"/g, "").replace(/"[^"]*$/, "")));
}

function parenZeroNote(query: string, tool = "everything_search"): string {
  if (!queryHasSearchParen(query)) return "";
  return `\n[${tool}: this answer is empty and the query contains parentheses. Everything has no grouping ` + "operator - a paren is an ordinary character matched inside a name - so a term like this one asks for " +
    "names that literally contain them (measured on a folder built for it: plain = 2 files, (plain) = the " + "one named (plain).txt, ((plain)) = 0; and `(aaa-oversized | *.bin)` = 0 where the same two atoms " +
    "without parentheses answered 3,854). A backslash is not an escape on this path: \\(plain\\) asks for a " + "name containing a backslash and answers nothing, so write a literal parenthesis plainly. If the " +
    "parentheses were not meant to be part of the file name, drop them; to group alternatives use <...> " + "instead]";
}

/** Disclosure for the scope everything_grep invents when `query` is omitted; carries the actual candidate-list query and, after a cap rescue, names the `!attributes:d` term. */
function defaultScopeNote(esQuery: string, rescued = false): string {
  return `[everything_grep: no query was given, so the candidates came from ${boundedEcho(esQuery)}` +
    // The cap rescue adds `!attributes:d`; the cap note beside this one owns the counts.
    (rescued
      ? " (the trailing !attributes:d is this tool's own - the cap note in this answer gives the row " + "and file counts)"
      : "") + " - Everything's path: function is a SUBSTRING test on the whole path, so every row whose " + "path contains node_modules or .git was skipped, .gitignore and .github files " + "included. Pass a query to choose the scope.]";
}

/** Zero drawn while a strict-matching switch was set may be that switch's fault; whole_word is listed only outside regex mode. */
function strictMatchZeroNote(flags: string[]): string {
  if (flags.length === 0) return "";
  const proofs: Record<string, string> = {
    case_sensitive: 'measured 2026-11-05 at C:\\tmp\\esq82-fix: ancestor:"C:\\TMP\\ESQ82-FIX" answered 7 rows with case_sensitive off and 0 rows with it on',
    diacritics: "measured 2026-11-06 in the same folder: `cafe` answered 2 rows (`cafe.txt` and `café.txt`) with diacritics off and 1 row with it on",
    whole_word: "measured 2026-11-06 in the same folder: `alpha` answered 2 rows (`alpha.txt` and `alphax.txt`) with whole_word off and 1 row with it on",
  };
  const proof = Object.keys(proofs).filter((f) => flags.includes(f)).map((f) => proofs[f]);
  const one = flags.length === 1;
  return "\n\nNote: this call set " + flags.map((f) => `\`${f}\``).join(" and ") + ", so this zero may be " + (one ? "that parameter's doing" : "those parameters' doing") + ", not the index's: a scope or name " +
    "spelled differently from the way the index stores " + (one ? "it matches nothing under that parameter" : "them matches nothing under those parameters") +
    " (" + proof.join("; ") + "). Re-run with " + (one ? "it off" : "them off") + ", or spell the target " + "the way the index stores it.";
}

export function noResultsText(query: string, regexUsed = false, strictFlags: string[] = [], patternIdx = 0,
  countSkipped: string | null = null, totalUnknown = false): string {
  const rootNote = backslashRootNote(query);
  // backslashRootNote() retracts the status steer for backslash-rooted scopes only; other explained zeros still keep the freshness half of the steer.
  const tips = rootNote === ""
    ? "Tips: check query syntax with everything_syntax. If you expected results, " + "run everything_status to check that the Everything app is running and the index is fresh " +
      "(it reports the newest indexed row and warns past 24 h; a file created or renamed after that " + "row can be missing). everything_status does not list the volumes this index covers - " +
      "everything_search with root: does, and a path on a volume it does not cover answers 0 forever."
    : "Tips: check query syntax with everything_syntax. The note below names a shape that cannot match " + "this index at all, so this answer does not send you to everything_status.";
  // A zero page carries the reason when no total answered: the count was skipped or the count call did not answer.
  const skipNote = countSkipped !== null
    ? `\n\nNote: no total answered here, so 0 rows is NOT proof that nothing matches: \`${countSkipped}\` is a ` + "value this index answers only by testing every entry, and this call did not count it "
      + "(details.countSkippedTerm names it)."
    : totalUnknown
      ? "\n\nNote: no total answered here, so 0 rows is NOT proof that nothing matches: this call asked the " + "count for this query and it did not answer in time, so the page can be empty because the count never "
        + "finished, not because nothing matches."
      : "";
  const base = `No results found for: ${boundedEcho(query)}\n` + tips + skipNote;
  // The paren hint is skipped for regex queries under either regex spelling.
  // Round 120: a zero-result answer is another unbudgeted answer, and backslashRootNote/parenZeroNote quote
  // the caller's query back - capped here for the same reason as the count answer above.
  return capNotesTotal(
    base + capAnswerNote(rootNote) + capAnswerNote(strictMatchZeroNote(strictFlags)) + cappedRegexZero(regexUsed, query, patternIdx) + (regexUsed || queryAsksRegex(query) ? "" : capAnswerNote(parenZeroNote(query))),
  );
}

// ONE builder for the `count_only` "is not applied to this answer" account. A count answer carries no rows, so
// anything else the caller asked for is absent from it and the answer says so instead of dropping it quietly
// (measured 2026-11-04: details, columns, sort and order each vanished without a word, and details.columns still
// echoed columns that were never fetched). TWO branches can answer a count - the refused-count one and the
// answered one - and each used to carry its own copy of these pushes and its own copy of the sentence; the
// copies were only ever correct by editing both (round 107 read them as a pair to prove they agreed), so there is
// now one side to edit. `list` is what `details.countOnlyIgnored` echoes; `note` is the rendered account ("" when
// nothing was dropped). The six possible entries are the parameters that change nothing about a count; `regex`,
// `case_sensitive`, `whole_word`, `match_path` and `diacritics` are deliberately absent because they change which
// rows the count covers, and `total_size` has its own line.
function countOnlyIgnoredAccount(
  params: { sort?: unknown; order?: unknown; limit?: unknown },
  detailsAsked: boolean,
  extraCols: string[],
  offset: number,
): { list: string[]; note: string } {
  const list: string[] = [];
  // Round 193 F-193-03: `details` and `columns` are TWO parameters, and a call that sent `details: true` and
  // never mentioned `columns` was being told its `columns` was dropped. Each is named only when the call sent
  // it, and the requested column list rides with the `columns` entry.
  if (detailsAsked) list.push("details");
  if (extraCols.length) list.push(`columns (${extraCols.join(", ")})`);
  if (params.sort) list.push(`sort=${String(params.sort)}`);
  if (params.order) list.push(`order=${String(params.order)}`);
  if (params.limit != null) list.push(`limit=${params.limit}`);
  if (offset > 0) list.push(`offset=${offset}`);
  return {
    list,
    note:
      list.length === 0
        ? ""
        : `\n[count_only returns the count only: ${list.join(", ")} ` + `${list.length === 1 ? "is" : "are"} not applied to this answer]`,
  };
}


export {
  backslashRootNote, blankColumnNote, boundingTermsOutsideJoin, buildResultText,
  capNarrowingNames, countOnlyIgnoredAccount, defaultScopeNote, duplicateColumnNote,
  emptyGroupBranch, groupBranchNote, groupBranchTexts, missingNarrowingNames,
  nameList, notOperatorNote, orLeakPair, parenAtom, parenZeroNote, patternPipeCount,
  patternScanClause, queryAsksRegex, queryHasSearchParen, regexPatternTermIndex,
  regexRequested, regexZeroNote, relabelShown, strictMatchZeroNote, unionTimeoutHint,
  unscopedBranchNote, unscopedGroupBranch,
};
