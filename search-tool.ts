import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_LINES, truncateHead,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  COLUMN_ALLOWLIST, COUNT_TIMEOUT_MS, DEFAULT_LIMIT, MAX_FETCH, MAX_LIMIT,
  MAX_OUTPUT_BYTES, MAX_PARAM_BYTES, TRUNCATION_MARKER_RESERVE, boundedEcho, capAnswerNote,
  capNotesToBudget, capNotesTotal, headBytes, parseCountAnswer, textAnswer,
} from "./shared";
import {
  FOREIGN_AT_SEARCH, PER_ENTRY_SORT_COLUMNS, SORT_COLUMNS, flagParam, foreignParamNote,
  intParam, matchFlagArgs, stringListParam, stringParam, termArgs, validateSortOrder,
  WHOLE_NUMBER_MAX,
} from "./params";
import { queryAtoms, splitQueryTerms } from "./query-ir";
import { metadataNotAskedBody, uncountableScanTerm } from "./query-analysis";
import {
  blankColumnNote, buildResultText, countGrammarNotes, countOnlyIgnoredAccount,
  duplicateColumnNote, esFailureMessage, groupBranchNote, noResultsText, notOperatorNote,
  orScopeNote, regexPatternTermIndex, regexRequested, relabelShown, unscopedBranchNote,
} from "./notes";
import {
  fetchEsList, prepareEsQuery, runEs, sizeAnswerOf, sizeSentence, widePropertyWalk,
} from "./es-list";

// ---------------------------------------------------------------------------
// Tool descriptions
// ---------------------------------------------------------------------------

const SEARCH_QUERY_DESCRIPTION =
  "Everything index query. Partial names match by default (wildcards apply to the " +
  "whole filename). '*' any characters (not across \\), '?' one character, '**' any " +
  "characters including \\; '|' = OR, '!' = NOT, \"...\" = exact phrase, <...> = grouping. " +
  "Common terms: ext:pdf · size:>100mb · size:1mb..10mb · " +
  "size:empty|tiny|small|medium|large|huge|gigantic · dm:today (date modified; also " +
  "yesterday, thisweek, lastweek, 10mins, 2days, 3weeks, 2024..2025) · dc:/da: (created/accessed) · " +
  "parent:C:\\Users (directly in) · ancestor: (any depth under) · parent-name: · " +
  "stem: · file:/folder: · regex:x (with the regex flag). " +
  "Quote EVERY function value that contains a space. Unquoted, a path-valued function " +
  "(ancestor:, parent:, path:) returns 0, but a NAME-valued one (file:, folder:, stem:, " +
  "parent-name:, childname:) splits the value and returns a plausible WRONG non-zero set " +
  "(measured: file:\"Program Files\" 0 vs file:Program Files 330). " +
  "Call everything_syntax for the full verified reference (including terms broken " +
  "on this 1.5 beta). " +
  `A query longer than ${MAX_PARAM_BYTES.toLocaleString("en-US")} bytes is refused before anything runs: es.exe is ` +
  "started with this text on its command line, and a count answer echoes it back.";

const SEARCH_DESCRIPTION =
  "Search the local Windows filesystem with the Everything index — instant, " +
  "machine-wide (typically <100 ms). PREFER this over find/ls/glob or bash directory " +
  "scans for file-by-name/path/extension/size/date questions; use everything_grep " +
  "for file CONTENTS (it reuses this index to pick the files, so the scan skips " +
  "the directory walk). count_only=true answers the count and no row list (add total_size for the byte " +
  "total). Two separate ceilings: ONE answer is cut at 15KB and says how many lines it dropped, and a call " +
  "never reads past the first 2000 matches, so offset stops there. Windows only.";


type SearchDetails = {
  query: string; esQuery: string; total: number | null; shown: number; offset: number;
  withDetails: boolean; columns: string[]; totalSizeBytes: number | null;
  totalSizeNote: string | null; countSkippedTerm: string | null;
  csvFallback: boolean; truncated: boolean; countOnlyIgnored: string[];
};

function searchDetails(
  d: Pick<SearchDetails, "query" | "esQuery" | "total" | "offset" | "columns"> & Partial<SearchDetails>,
): SearchDetails {
  return {
    query: d.query, esQuery: d.esQuery, total: d.total, offset: d.offset, columns: d.columns,
    shown: d.shown ?? 0, withDetails: d.withDetails ?? false, totalSizeBytes: d.totalSizeBytes ?? null,
    totalSizeNote: d.totalSizeNote === undefined ? "no -get-total-size call was made" : d.totalSizeNote,
    countSkippedTerm: d.countSkippedTerm ?? null, csvFallback: d.csvFallback ?? false,
    truncated: d.truncated ?? false, countOnlyIgnored: d.countOnlyIgnored ?? [],
  };
}

export function registerSearchTool(pi: ExtensionAPI) {
  // ---- everything_search --------------------------------------------------

  pi.registerTool({
    name: "everything_search",
    label: "Everything Search",
    description: SEARCH_DESCRIPTION,
    promptSnippet:
      "File search on this machine: Everything index — instant, machine-wide.",
    promptGuidelines: [
      "File search: use everything_search for any file-by-name/path/extension question — instant, machine-wide — including 'all X under folder Y' globs (ancestor:/path:, !path:node_modules to skip deps). find/ls only inside the repo: they walk disk and drown in node_modules. Content search with a name/path/type/date clue: use everything_grep (Everything picks the files, ripgrep scans that explicit list, no walk); plain grep only for content-only search (no scoping clue) or scope:'symbol'",
    ],
    parameters: Type.Object({
      query: Type.String({ description: SEARCH_QUERY_DESCRIPTION }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Max results to return (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`,
        }),
      ),
      offset: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            "Skip the first N matches (paginate with limit). Hard ceiling: only the first " +
            "2000 matches are ever fetched, so offset must stay below 2000 - narrow the " +
            "query (or sort) to reach anything past that. An offset at or past 2000 answers with that " +
            "explanation instead of scanning, and a page the ceiling cuts short says so in the output.",
        }),
      ),
      sort: Type.Optional(
        StringEnum(
          [...SORT_COLUMNS],
          {
            description:
              "Sort results by this field (default: index order, typically name). Six of the nine cost " +
              "tens of milliseconds whatever the query matches; `attributes`, `date-created` and " +
              "`date-accessed` order EVERY match before they can return a page and are refused past 1,500,000 " +
              "matches - that refusal is priced on a count, so a query whose count is never asked (scan-only " +
              "terms, see `count_only`) is not priced and runs anyway. Direction comes from `order`; a property " +
              "sort reads EVERY match and an unlisted name is refused. Rows are grouped by KIND before the key: " +
              "folder rows print first ascending and last descending. `attributes` orders by Everything's attribute " +
              "ORDER, not the numeric column, and `date-recently-changed` is blank on every row of every kind " +
              "measured. See `syntax.md` and the extension README for measured bands, examples and grouping details.",
          },
        ),
      ),
      order: Type.Optional(
        StringEnum(["ascending", "descending"], {
          description:
            "Sort direction (default ascending; only meaningful beside `sort` - a lone `order` is accepted, "
            + "changes nothing, and the answer names it as inert).",
        }),
      ),
      details: Type.Optional(
        Type.Boolean({
          description:
            "Include size (bytes) and ISO date-modified columns for each result.",
        }),
      ),
      count_only: Type.Optional(
        Type.Boolean({
          description:
            "Return only the total match count, no paths. A query whose ONLY narrowing is un-indexed " +
            "scan terms (`dc:`, `content:`, `attrib:`/`attributes:` except the indexed `attributes:d` DIRECTORY flag) " +
            "has no count to fetch on this box and says so instead of waiting; `da:` refuses even beside indexed " +
            "terms. `details`/`columns`, `sort`/`order`, `limit` and `offset` do not apply and the output names any " +
            "ignored ones. For large matches, run this FIRST (with `total_size` for bytes). An unreadable count is " +
            "reported unreadable, never zero. See the extension README for measured walk leashes and scope details.",
        }),
      ),
      regex: Type.Optional(
        Type.Boolean({
          description:
            "Treat the FIRST query term as a regular expression: es.exe's -regex consumes exactly one " +
            "argument, so later terms stay ordinary searches; es.exe's engine matches the filename (the whole path " +
            "with match_path). Its grammar is PCRE-family and DIFFERENT from everything_grep's ripgrep default " +
            "dialect: `[[:alpha:]]`, `\\p{L}`, `(?i:)`, `(?>…)`, `\\K`, `\\A`, `\\z` and `(?P<name>` work here " +
            "(while `\\k<name>` after a named group does not). An unquoted SPACE inside a pattern is a term " +
            "separator (quote it for a literal phrase); an unparseable pattern answers 0 with exit code 0 and no " +
            "diagnostic, so a zero is not proof the pattern was valid. With everything_grep the same string may be " +
            "refused or read differently.",
        }),
      ),
      case_sensitive: Type.Optional(
        Type.Boolean({
          description:
            "Case-sensitive matching (default: case-insensitive). Applies to EVERY part of the query, scope " +
            "values included. Write the scope the way the index stores it, or leave this parameter off.",
        }),
      ),
      whole_word: Type.Optional(
        Type.Boolean({
          description:
            "Match whole words only. INERT in regex mode: es.exe ignores whole-word matching when a regular " +
            "expression is in play, for `regex: true` and an in-query `regex:` term alike; the answer says so. " +
            "To bound an expression, carry the bound inside it (`\\balpha\\b`) or drop the regex.",
        }),
      ),
      match_path: Type.Optional(
        Type.Boolean({
          description:
            "Match the full path (not just the filename).",
        }),
      ),
      diacritics: Type.Optional(
        Type.Boolean({
          description:
            "Match diacritical marks exactly. Default: diacritics are ignored (é matches e). Accent folding never " +
            "drops a hyphen — `ignore-punctuation:` does — and unlike case_sensitive this changes accent folding " +
            "ONLY, not case: an UPPER-cased search term and an UPPER-cased scope still answer with it on.",
        }),
      ),
      total_size: Type.Optional(
        Type.Boolean({
          description:
            "Also return the total size (bytes) of ALL matches for the query. When es.exe gives no " +
            "byte total (a timeout, an error, an unreadable reply) the output prints " +
            "'total size: unknown' and says which, instead of printing nothing.",
        }),
      ),
      columns: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Extra property columns per result (implies details). 55-name allowlist: " +
            COLUMN_ALLOWLIST.map((c) => `\`${c}\``).join(", ") + ". " +
            "A column's value depends on FILE KIND: scope the query to that kind (`ext:jpg`, `ext:mp3`, `ext:pdf`, `ext:dll`). " +
            "A FOLDER row carries no file-type property (`extension`, `content-type`, `file-signature` and shell media/document columns are blank), " +
            "and an `ancestor:` listing returns subdirectories FIRST, so shell-property probes there read all-blank; " +
            "filesystem-native columns do fill folders. A blank field means the file carries no value, not a dead column. " +
            "Invalid names are refused with this allowlist. See everything_syntax(include_columns:true) and the extension README " +
            "§Property column names for per-column density, blank semantics and cost measurements.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const query = stringParam("query", params.query).trim();
      if (!query) throw new Error("query must be a non-empty string");
      const limit = intParam("limit", params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
      const offset = intParam("offset", params.offset, 0, 0, WHOLE_NUMBER_MAX);
      // Every BOOLEAN this tool reads goes through flagParam, once, here. pi does not validate tool
      // parameters at runtime (round 82) and the reads used to disagree with each other: `if (params.count_only)`
      // is truthiness, so `count_only:"false"` took the count-only branch (measured 2026-11-05: it answered
      // "5 file(s) match:" where `count_only:false` answers the 5-row listing), while `params.details === true`
      // took `details:"true"` OFF (no size/date columns). `asked` is what the rest of this function reads,
      // so no site can re-invent the comparison.
      const asked = {
        regex: flagParam("regex", params.regex),
        caseSensitive: flagParam("case_sensitive", params.case_sensitive),
        wholeWord: flagParam("whole_word", params.whole_word),
        matchPath: flagParam("match_path", params.match_path),
        diacritics: flagParam("diacritics", params.diacritics),
        details: flagParam("details", params.details),
        countOnly: flagParam("count_only", params.count_only),
        totalSize: flagParam("total_size", params.total_size),
      };
      // sort/order are checked for EVERY branch (round 84 F-84-5). The list runner has refused an unpriced
      // name since round 82, but with count_only:true the parameter never reaches that runner, so the same
      // bad name answered "[count_only returns the count only: sort=bitrate is not applied to this answer]"
      // here and `sort:{}` echoed "sort=[object Object]" - the verdict depended on an unrelated parameter.
      validateSortOrder(params.sort, params.order);
      // TypeBox leaves these optional fields typed `unknown`; validateSortOrder above has already
      // refused a bad name, and these locals are the string values the pipeline may use.
      const sortParam = typeof params.sort === "string" ? params.sort : undefined;
      const orderParam = typeof params.order === "string" ? params.order : undefined;

      const prep = prepareEsQuery(query);

      // raw es.exe answers each column once at the LAST position it was asked for; de-duplicate first-mention-first before the call so the first request survives and es.exe never sees a duplicate. Say what dropped.
      const requestedCols = stringListParam("columns", params.columns);
      const extraCols = [...new Set(requestedCols)];
      const droppedCols = requestedCols.filter((c, i) => requestedCols.indexOf(c) !== i);
      const badCols = extraCols.filter((c) => !COLUMN_ALLOWLIST.includes(c));
      if (badCols.length > 0) {
        // Round 183 F-183-04: the details-row clause is why `path`, `size` and `date-modified` are refused
        // - those are columns every details row already carries. Printed for EVERY unknown name it told a
        // caller that their unrecognised name failed because it was already in the row, so the clause now
        // rides only the names it actually describes.
        const alreadyInRow = badCols.filter((c) => c === "path" || c === "size"
          || c === "size-bytes" || c === "date-modified");
        throw new Error(
          `Unknown column(s) for everything_search: ${boundedEcho([...new Set(badCols)].join(", "))}. ` +
            (alreadyInRow.length > 0
              ? `path, size-bytes and date-modified are already in every details row (that is why asking `
                + `for one of them fails); `
              : "")
            + `the extra columns available are: ${COLUMN_ALLOWLIST.join(", ")}`,
        );
      }
      const detailsMode = asked.details || extraCols.length > 0;
      // Notes that describe the WHOLE answer (page-cut, duplicate columns, total size). They are
      // appended after the byte cut, not before it, so a long page cannot drop them - see outText.
      let trailingNotes = "";
      // Round 167 F-167-01: the ignored-parameter note used to run one way (grep named search's twelve,
      // search named nothing). The same sentence runs here now, and the `count_only` answer carries it
      // beside its own "is not applied" account. The throwing paths (unknown column, refused sort) die
      // before notes exist, so a call that both sends a foreign key and asks for something refused reports
      // the refusal only.
      const foreignSearchNote = foreignParamNote("everything_search", params, FOREIGN_AT_SEARCH);
      if (foreignSearchNote !== "") trailingNotes += capAnswerNote(foreignSearchNote);

      // Built once because both the count_only price check and the list call use them.
      const matchFlags = matchFlagArgs({
        regex: asked.regex,
        caseSensitive: asked.caseSensitive,
        wholeWord: asked.wholeWord,
        matchPath: asked.matchPath,
        diacritics: asked.diacritics,
      });
      // count_only / total_size: fast calls, no result fetch
      if (asked.countOnly) {
        // Refuse a count that cannot be answered NOW instead of waiting out the leash; a scan-only term beside an indexed term keeps the normal path. Measured: `dc:2026-11-01 ext:exe` counted 97 in 116 ms (2026-11-06); 99 in 2 s was the 2026-11-04 reading.
        const deadTerm = uncountableScanTerm(
          prep.esQuery,
          splitQueryTerms(prep.esQuery),
          asked.regex ? 0 : -1,
        );
        // A per-entry value function with partners is priced from one indexed count before this count call.
        const wideTerm = deadTerm
          ? null
          : await widePropertyWalk(prep.esQuery, matchFlags, signal, "count");
        const dead = deadTerm ?? wideTerm;
        if (dead) {
          const { list: skippedIgnored, note: ignoredNote } = countOnlyIgnoredAccount(
            params,
            asked.details === true,
            extraCols,
            offset,
          );
          const why = metadataNotAskedBody(dead);
          return {
            content: [
              {
                type: "text",
                text:
                  `${prep.escapeWarning}No count asked for: ${boundedEcho(query)}\n${why}` +
                  // Keep the refusal notes under the set ceiling like every other note set.
                  capNotesTotal(
                    (asked.totalSize
                      ? "\ntotal size: unknown - no -get-total-size call was made either, for the same "
                        + "reason as the count"
                      : "") + ignoredNote + capAnswerNote(foreignSearchNote),
                  ),
              },
            ],
            // totalSizeNote is the SIZE account only; the refusal body stays in the text and countSkippedTerm marks the branch.
            details: searchDetails({
              query,
              esQuery: prep.esQuery,
              total: null,
              offset,
              columns: extraCols,
              totalSizeNote: asked.totalSize
                ? "no -get-total-size call was made either, for the same reason as the count"
                : "no -get-total-size call was made",
              countOnlyIgnored: skippedIgnored,
              countSkippedTerm: dead?.term ?? null,
            }),
          };
        }
        // -get-total-size sums index sizes and is cheap; an un-indexed value walk is already priced at the count lease above.
        const totalSizeP = asked.totalSize
          ? runEs(["-get-total-size", ...termArgs(matchFlags, splitQueryTerms(prep.esQuery))], signal, COUNT_TIMEOUT_MS)
          : null;
        const [r, ts] = await Promise.all([
          runEs(["-get-result-count", ...termArgs(matchFlags, splitQueryTerms(prep.esQuery))], signal, COUNT_TIMEOUT_MS),
          totalSizeP ?? Promise.resolve(null),
        ]);
        if (r.spawnError || r.code !== 0)
          throw new Error(esFailureMessage(r, prep.esQuery, asked.regex ? 0 : -1));
        const rawCount = r.stdout.toString("utf-8").trim();
        // Strict integer parse: a non-integer reply is null (unanswered), never zero.
        const n = parseCountAnswer(rawCount);
        const size = sizeAnswerOf(ts, n);
        const countLine =
          n != null
            // "matching" counts index rows (folders included); every query-shape note and zero hint comes from countGrammarNotes.
            ? `${n.toLocaleString("en-US")} matching: ${boundedEcho(query)}` +
              countGrammarNotes(asked, query, n)
            : `The Everything count did not answer in a readable form for: ${boundedEcho(query)}\n` +
              `es.exe exited 0 and answered ${
                rawCount ? `"${rawCount.slice(0, 40)}"` : "nothing"
              } to -get-result-count. That is NOT zero matches: check everything_status, or re-run ` +
              `without count_only and read the header (it says "total unknown" when the total is dark).` +
              // Query-shape notes describe the query even when the count reply was unreadable; zero-only hints are excluded inside the builder.
              countGrammarNotes(asked, query, null);
        // The "is not applied" account, shared with the refused-count branch (see countOnlyIgnoredAccount).
        const { list: ignored, note: ignoredNote } = countOnlyIgnoredAccount(
          params,
          asked.details === true,
          extraCols,
          offset,
        );
        return {
          content: [
            {
              type: "text",
              text:
                `${prep.escapeWarning}${countLine}` +
                // Round 180 F-3: these three are whole-answer notes too, and this return has NO truncateHead
                // behind it - measured today the fullest shape sits 640 bytes under MAX_OUTPUT_BYTES with
                // nothing enforcing that. Each is capped at its own site the way the list path caps its own,
                // and round 187 F-4 puts the SET under MAX_NOTES_TOTAL_BYTES like every other note set, so the
                // README's "bounded at their own sites and by that set ceiling" is enforced on this shape.
                capNotesTotal(
                  `${asked.totalSize ? capAnswerNote(sizeSentence({ ...size, count: n, query })) : ""}` +
                    capAnswerNote(ignoredNote) + capAnswerNote(foreignSearchNote),
                ),
            },
          ],
          details: searchDetails({
            query,
            esQuery: prep.esQuery,
            total: n,
            offset,
            columns: extraCols,
            totalSizeBytes: size.bytes,
            totalSizeNote: size.note,
            countOnlyIgnored: ignored,
          }),
        };
      }

      const fetchCount = Math.min(offset + limit, MAX_FETCH);
      const list = await fetchEsList({
        query,
        regex: asked.regex,
        caseSensitive: asked.caseSensitive,
        wholeWord: asked.wholeWord,
        matchPath: asked.matchPath,
        diacritics: asked.diacritics,
        sort: sortParam,
        order: orderParam,
        fetchCount,
        offset,
        detailsMode,
        extraCols,
        totalSize: asked.totalSize,
        signal,
      });

      const lines = list.lines.slice(offset, offset + limit);
      const total = list.total;
      const totalBytes = list.totalSizeBytes;

      let text: string;
      if (lines.length === 0) {
        if (offset >= MAX_FETCH) {
          // True whatever the count says - and the count is exactly what does not answer on a
          // scanning query, where this path used to print a plain "no results" and send the reader
          // hunting for a query problem that is really the ceiling.
          text =
            (total != null
              ? `${total.toLocaleString("en-US")} matching, but `
              : list.countSkippedTerm
                ? "No count was asked for this query (total unknown); either way, "
                : "The total did not answer; either way, ") +
            // The arms below offer narrowing because there it genuinely re-selects the fetched set.
            // THIS branch is gated only on offset >= MAX_FETCH, so the fetch has already stopped and
            // nothing but the offset moves the window (measured 2026-11-06 at offset 2000: the same
            // sentence printed over 6,987 rows, over a 2-row narrowed query, and with sort=size).
            `offset ${offset} is at or past the ${MAX_FETCH}-row fetch ceiling, so this window can ` +
            `hold no row. Lower the offset - the only lever at this offset. Narrowing the query or ` +
            `changing sort changes WHICH rows sit inside the first ${MAX_FETCH}; reach those rows ` +
            `from a lower offset.`;
        } else if (total != null && total > 0) {
          // Two different reasons for an empty window, and only one of them is the fetch ceiling: when the
          // WHOLE answer is smaller than the offset, narrowing cannot add rows behind the end of the answer.
          // Round 160 F-160-8 (measured: `ext:heic` holds 124 rows; offset 200 was past the answer's end).
          text = (total != null && total < MAX_FETCH)
            ? `${total.toLocaleString("en-US")} matching, but none in this window (offset ${offset}, ` +
              `limit ${limit}) - the whole answer holds ${total.toLocaleString("en-US")} rows, so offset ` +
              `${offset} is past its end. Lower the offset to see the last rows; narrowing the query ` +
              `cannot add rows behind the end of the answer.`
            : `${total.toLocaleString("en-US")} matching, but none in this window (offset ${offset}, ` +
              `limit ${limit}). At most ${MAX_FETCH} rows are fetched, so offset must be below ` +
              `${MAX_FETCH} - lower the offset, or narrow the query to reach later rows.`;
        } else if (total == null && offset > 0) {
          // Round 191 F-191-2: an empty WINDOW is not a zero-result answer when the total was never measured.
          // The known-total arm above can say "the whole answer holds N rows, so offset X is past its end";
          // with no total this answer cannot tell "the query is empty" from "the window sits past the rows",
          // so it must not print "No results found" - a caller paginating a scan-only query (no count is ever
          // asked for one, e.g. `dc:today`, driven 2026-11-07) was told its query matches nothing.
          text = `No rows in this window (offset ${offset}, limit ${limit}), and the total for this query ` +
            `did not answer - so this answer is NOT a claim that the query matches nothing. Rows may sit ` +
            `behind this window: lower the offset, or set it to 0, to see what the fetch holds.`;
        } else {
          // whole_word is a proven narrower (2 rows to 1), so it belongs beside the other two - but ONLY
          // outside regex mode, where it is inert: blaming it for a zero there would be a new wrong reason.
          text = noResultsText(query, regexRequested(asked, query),
            [asked.caseSensitive ? "case_sensitive" : "", asked.diacritics ? "diacritics" : "",
              asked.wholeWord && !regexRequested(asked, query) ? "whole_word" : ""]
              .filter((f) => f !== ""),
            regexPatternTermIndex(asked, query),
            list.countSkippedTerm?.term ?? null,
            total == null);
        }
      } else {
        const header =
          extraCols.length > 0
            ? `path\tsize-bytes\tdate-modified\t${extraCols.join("\t")}`
            : "path\tsize-bytes\tdate-modified";
        const body = detailsMode ? [header, ...lines] : lines;
        text = buildResultText(query, total, offset, lines.length, body, list.countSkippedTerm);
        // A page shorter than asked for WHILE more rows exist was cut by the fetch ceiling, not by
        // the query. Measured 2026-11-04: offset 1995 + limit 100 on a 15,035-row query printed 5 rows
        // under a header that read like the query had run out ("showing 5 after offset 1995").
        if (total != null && lines.length < limit && total > offset + lines.length) {
          trailingNotes += capAnswerNote(
            `\n[page cut short: one call fetches at most the first ${MAX_FETCH} matches, and offset ` +
            `${offset} + limit ${limit} reaches past that - lower the limit, or narrow the query (or ` +
            `change sort) to bring the rows you want inside the first ${MAX_FETCH}]`);
        }
        // Columns were de-duplicated before the call; say which duplicate names were dropped so the header matches the answer.
        if (droppedCols.length > 0) trailingNotes += capAnswerNote(duplicateColumnNote(droppedCols));
        // A column blank on every fetched row is an install fact, not proof the file lacks a value.
        if (extraCols.length > 0 && lines.length > 0) {
          const blankCols = extraCols.filter((_, i) =>
            lines.every((l) => (l.split("\t")[3 + i] ?? "").trim() === ""));
          if (blankCols.length > 0) trailingNotes += capAnswerNote(blankColumnNote(blankCols, lines.length));
        }
      }
      // A leading `!` is Everything's NOT, not a literal name: explain that on answered and empty answers using grammar atoms.
      trailingNotes += capAnswerNote(notOperatorNote(
        queryAtoms(query).atoms,
        query,
        asked.regex ? 0 : -1,
      ));
      // A top-level `|` leaks on an unscoped side; under regex only the pattern term's pipe is alternation.
      trailingNotes += capAnswerNote(orScopeNote(query, asked.regex ? 0 : -1));
      // Empty group alternatives match everything; a group alternative with no scope is the union of its branches.
      trailingNotes += capAnswerNote(
        groupBranchNote(query, asked.regex ? 0 : -1)
        || unscopedBranchNote(query, asked.regex ? 0 : -1));
      if (asked.totalSize) {
        // A total that did not answer is admitted by sizeSentence, naming the actual failure.
        trailingNotes += capAnswerNote(
          sizeSentence({ bytes: totalBytes, note: list.totalSizeNote, count: total, query }));
      }
      // `order` without `sort` is accepted and silently inert (a direction reverses a sort that
      // is not there); named, never swallowed - the discipline count_only answers already apply.
      if (orderParam && !sortParam) {
        trailingNotes += capAnswerNote(
          `\n[everything_search: order=${orderParam} was accepted but changes nothing here - no ` +
          "`sort` was asked for, and a direction only reverses an existing order.]");
      }
      // whole_word is inert in regex mode; say so instead of silently returning a wider set.
      if (asked.wholeWord && regexRequested(asked, query)) {
        trailingNotes += capAnswerNote(
          "\n[everything_search: whole_word was accepted but changes nothing here - es.exe ignores " +
          "whole-word matching in regex mode (measured 2026-11-06 at C:\\tmp\\esq82-fix: `alpha` with " +
          "whole_word answered 1 row, with regex answered 2, and with both answered the same 2), so this " +
          "answer is NOT whole-word narrowed. Either drop `regex` and keep whole_word, or carry the bound " +
          "in the expression (`\\balpha\\b`).]");
      }
      // A match-set sort with no askable count is never priced; say that it may have ordered every match.
      if (sortParam && PER_ENTRY_SORT_COLUMNS.includes(sortParam) && list.countSkippedTerm) {
        trailingNotes += capAnswerNote(
          `\n[everything_search: sort=${sortParam} was not priced for this query - no count was askable `
          + "(see `count_only`), so this answer may have ORDERED EVERY MATCH inside the list budget instead "
          + "of being refused. Narrow the query (`ext:`, `path:`, `ancestor:`) or drop the sort.]");
      }
      if (prep.escapeWarning) text = prep.escapeWarning + text;

      // Reserve marker and whole-answer note bytes before cutting rows; eleven LIST-answer sites cap each note before its bytes leave the row budget.
      let notes = capNotesTotal(trailingNotes);
      let notesBytes = Buffer.byteLength(notes);
      let maxContentBytes = MAX_OUTPUT_BYTES - TRUNCATION_MARKER_RESERVE - notesBytes;
      let trunc = truncateHead(text, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: maxContentBytes,
      });
      // If the header cannot fit beside saturated notes, keep the first line and cut notes further rather than losing the answer.
      if (trunc.firstLineExceedsLimit) {
        const lineEnd = text.indexOf("\n");
        const firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd);
        const firstLineBytes = Buffer.byteLength(firstLine);
        const notesBudget = Math.max(0, MAX_OUTPUT_BYTES - TRUNCATION_MARKER_RESERVE - firstLineBytes);
        notes = capNotesToBudget(trailingNotes, notesBudget);
        notesBytes = Buffer.byteLength(notes);
        maxContentBytes = MAX_OUTPUT_BYTES - TRUNCATION_MARKER_RESERVE - notesBytes;
        trunc = truncateHead(text, {
          maxLines: DEFAULT_MAX_LINES,
          maxBytes: maxContentBytes,
        });
      }
      // Absolute guard: the first line alone over the content ceiling. It cannot happen for the
      // bounded header (query echo plus fixed metadata prose stays under 6 KB), but never emit an
      // empty content beside a marker merely because the header was long.
      if (trunc.firstLineExceedsLimit) {
        const hardLimit = MAX_OUTPUT_BYTES - TRUNCATION_MARKER_RESERVE;
        const lineEnd = text.indexOf("\n");
        const firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd);
        const restText = lineEnd === -1 ? "" : text.slice(lineEnd + 1);
        const suffix = " ... [header truncated]";
        const cutHeader = headBytes(firstLine, Math.max(0, hardLimit - Buffer.byteLength(suffix))) + suffix;
        notes = "";
        notesBytes = 0;
        maxContentBytes = hardLimit;
        trunc = truncateHead(cutHeader + (restText ? "\n" + restText : ""), {
          maxLines: DEFAULT_MAX_LINES,
          maxBytes: maxContentBytes,
        });
      }
      // After a byte/line cut the header must describe what RENDERED, not what was
      // asked for: an unrelabelled header reads as a promise the response does not keep
      // (observed 2026-11-04: "28,972 matching (showing 500)" above 187 lines).
      // Round 155 F-6: MEASURE the echo's height instead of guessing 1 - `stringParam` accepts a
      // query carrying a newline and the verbatim `query:` echo renders one row per break, which a
      // guessed constant would credit to the kept-content share.
      const echoText = lines.length > 0 ? boundedEcho(query) : "";
      const echoRows = 1 + (echoText.match(/\n/g)?.length ?? 0);
      // Round 189 F-2: prepareEsQuery CONCATENATES the escape warning with the aged-build/`-argv` warning
      // and each ends in a newline, so a query tripping BOTH prepends TWO lines while this credited one -
      // which made rowsKept, the relabelled header and this marker's row figure claim one row more than
      // the answer rendered. Count the newlines, the way echoRows above measures the echo's height. The
      // both-warnings shape is unreachable on this box (the second needs the -argv gate reading NO, and the
      // suite's aged stub cannot serve a list fetch, so no byte-cut page exists there): case 216 pins this
      // expression and both warning terminators.
      const warnLines = prep.escapeWarning ? (prep.escapeWarning.match(/\n/g)?.length ?? 0) : 0;
      const structural =
        warnLines +
        (lines.length > 0 ? 1 + echoRows + (detailsMode ? 1 : 0) : 0);
      const rowsKept = trunc.truncated
        ? Math.max(0, trunc.outputLines - structural)
        : lines.length;
      // The whole-answer notes go OUTSIDE the byte-budgeted content: a long page used to delete them,
      // because only the marker's bytes were reserved (measured 2026-11-04 - a page-cut answer that
      // also hit the 15 KB budget printed neither the `total size:` line nor the `[page cut short: …]`
      // note it had built).
      const outText = (trunc.truncated
        // One answer must not say "showing N" in two populations: the header N is ROWS (rowsKept)
        // and this marker's N was LINES, so the only arithmetic a caller could do looked like a loss
        // of the structural lines (round 169 F-2: header 148 against marker 151 of 303). Both figures
        // are printed now, so the 3-line difference is visible as what it is.
        // Round 189 F-1: the tail used to offer "lower limit/offset". Rendered rows are
        // min(limit, MAX_FETCH - offset), so LOWERING the offset can only GROW the page - the sibling
        // `[page cut short: …]` note names only levers that do work, and the two must not disagree.
        ? `${relabelShown(trunc.content, rowsKept)}\n[truncated at ` +
            `${trunc.truncatedBy === "bytes" ? `${MAX_OUTPUT_BYTES / 1024}KB` : `${trunc.maxLines} lines`}: ` +
            `showing ${trunc.outputLines} of ${trunc.totalLines} lines `
            + `(${rowsKept} of ${Math.max(0, trunc.totalLines - structural)} rows) — refine the query, `
            + "drop columns/details, or lower the limit]"
        : trunc.content) + notes;
      // Same key as the count_only answer's, empty here, so a caller can read it on every
      // everything_search response instead of guessing which shape ran.
      return textAnswer(outText, searchDetails({
        query,
        esQuery: prep.esQuery,
        total,
        offset,
        columns: extraCols,
        shown: trunc.truncated ? rowsKept : lines.length,
        withDetails: detailsMode,
        totalSizeBytes: totalBytes,
        totalSizeNote: list.totalSizeNote,
        countSkippedTerm: list.countSkippedTerm?.term ?? null,
        csvFallback: list.csvFallback,
        truncated: trunc.truncated,
      }));
    },
  });
}

export { searchDetails };
export type { SearchDetails };
