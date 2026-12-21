import type { ParamShape } from "./shared";
import {
  MAX_ECHO_BYTES, MAX_PARAM_BYTES, boundedEchoHead, byteLen, paramTooLongBody,
} from "./shared";

// Parameters owned by the other tool: pi does not validate parameters at runtime, so grep/search must name ignored keys instead of letting a caller think they applied. `query` and `limit` belong to both and stay out.
const SEARCH_ONLY_PARAMS = [
  "sort", "order", "offset", "columns", "details", "count_only", "total_size", "regex",
  "case_sensitive", "whole_word", "match_path", "diacritics",
] as const;

// The same list in the other direction; suite case 133 holds both lists against the registered schemas.
const GREP_ONLY_PARAMS = ["pattern", "ignoreCase", "literal", "context", "summary"] as const;

// Parameters owned by a third tool of this extension, paired with the owner name.
const OTHER_OWNED_PARAMS: ReadonlyArray<readonly [string, string]> = [
  ["path", "everything_folder_size"],
  ["force", "everything_status"],
  ["include_columns", "everything_syntax"],
];

/** Bracketed note naming parameters owned by another tool, or "" when none were sent. Unknown keys stay silent. */
function foreignParamNote(thisTool: string, params: object,
  foreign: ReadonlyArray<readonly [string, string]>): string {
  const hits = foreign.filter(([k]) => k in params);
  if (hits.length === 0) return "";
  const owners = new Map<string, string[]>();
  for (const [k, owner] of hits) {
    const bucket = owners.get(owner);
    if (bucket) bucket.push(k);
    else owners.set(owner, [k]);
  }
  // The verb belongs to the OWNER, which is always one tool: "everything_grep has summary, context".
  const ownerText = [...owners.entries()]
    .map(([o, ks]) => `${o} has ${ks.join(", ")}`)
    .join("; ");
  const names = hits.map(([k]) => k);
  const one = names.length === 1;
  return `\n[${thisTool}: ${names.join(", ")} ${one ? "is not a parameter" : "are not parameters"} of this ` +
    `tool and ${one ? "was" : "were"} ignored - ${ownerText}.]`;
}

const FOREIGN_AT_GREP: ReadonlyArray<readonly [string, string]> = OTHER_OWNED_PARAMS;
const FOREIGN_AT_SEARCH: ReadonlyArray<readonly [string, string]> = [
  ...GREP_ONLY_PARAMS.map((k): readonly [string, string] => [k, "everything_grep"]),
  ...OTHER_OWNED_PARAMS,
];


/** Sort names accepted by the schema and forwarded to es.exe; the schema enum and refusal text read this one list.
 *  SIX of the nine stay flat at every scale the extension README names (`name`, `path`, `size`, `extension`,
 *  `date-modified`, `date-recently-changed`); their 35-49 ms as es.exe / 54-77 ms here bands live in the extension README.
 *  The other three are priced per match set and refused past 1,500,000 matches. */
const SORT_COLUMNS = ["name", "path", "size", "extension", "date-created", "date-modified",
  "date-accessed", "date-recently-changed", "attributes"] as const;

/** The three sorts that materialize a per-entry property for every match before returning a page. */
const PER_ENTRY_SORT_COLUMNS: readonly string[] = ["attributes", "date-created", "date-accessed"];

/** Measured cost per match-set sort at 324,987 entries, quoted by the refusal. */
const PER_ENTRY_SORT_MEASURED: Record<string, string> = {
  attributes: "4,264-4,339 ms",
  "date-created": "4,182-4,219 ms",
  "date-accessed": "4,129-4,184 ms",
};

/** Policy limit for match-set sorts: above this line the list runner refuses instead of spending the 30 s leash. Not a measured capacity; the pre-count needed to price it runs first. */
const PER_ENTRY_SORT_MAX_ROWS = 1_500_000;


/** Append `--` before query terms so a leading `-` is not parsed as a switch. Under `-regex` the terminator moves after the pattern term. */
function termArgs(matchFlags: string[], terms: string[]): string[] {
  if (matchFlags.includes("-regex") && terms.length > 0) {
    return [...matchFlags, terms[0], "--", ...terms.slice(1)];
  }
  return [...matchFlags, "--", ...terms];
}

/** The largest number `intParam` passes through unchanged: a parameter with no declared maximum
 *  (`offset`, `context`) still has to be a FINITE whole number, and nothing above this is reachable
 *  anyway - the list fetch is 2,000 rows and an `offset` past it gets its own explanation. */
const WHOLE_NUMBER_MAX = Number.MAX_SAFE_INTEGER;

/** Read a BOOLEAN tool parameter. pi passes parameters through WITHOUT validating them against the
 *  schema (round 82 proved it: `sort:"bitrate"` reached es.exe), so a caller's `"false"` is a NON-EMPTY
 *  STRING and plain truthiness turns the flag ON - the opposite of what it says. A real boolean passes;
 *  the words true/false are read as they mean; anything else is refused with the value quoted, because a
 *  guessed flag is not recoverable from the answer. */
function flagParam(name: string, raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const t = raw.trim().toLowerCase();
    if (t === "true") return true;
    if (t === "false") return false;
  }
  throw new Error(
    `${name} must be true or false; it got ${showParamValue(raw)}. ` +
      `pi does not check tool parameters against their schema, so this tool does.`,
  );
}

/** Whole-number parameter: out-of-range numbers clamp; non-numbers are refused (NaN must never reach -n). */
function intParam(
  name: string,
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw === null) return fallback;
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim())
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(n)) {
    const range =
      max === WHOLE_NUMBER_MAX
        ? `a whole number of ${min} or more`
        : `a whole number from ${min} to ${max}`;
    throw new Error(
      `${name} must be ${range}; it got ${showParamValue(raw)}. ` +
        `pi does not check tool parameters against their schema, so this tool does.`,
    );
  }
  return Math.min(Math.max(Math.floor(n), min), max);
}

/** String parameter: non-strings are refused, and oversized values are refused with the input guard. */
function stringParam(name: string, raw: unknown, shape: ParamShape = "sent"): string {
  if (typeof raw !== "string") {
    throw new Error(
      `${name} must be a string; it got ${showParamValue(raw)}. ` +
        `pi does not check tool parameters against their schema, so this tool does.`,
    );
  }
  if (byteLen(raw) > MAX_PARAM_BYTES) throw new Error(paramTooLongBody(name, byteLen(raw), shape));
  return raw;
}

/** Array-of-strings parameter: a bare string is refused instead of spreading into characters; elements are type- and size-checked. */
function stringListParam(name: string, raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new Error(
      `${name} must be an array of column-name strings; it got ${showParamValue(raw)}. ` +
        `A single name still goes in the array: ["width"].`,
    );
  }
  return raw.map((v, i) => {
    if (typeof v !== "string") {
      throw new Error(
        `${name}[${i}] must be a column-name string; it got ${showParamValue(v)}. ` +
          `The names this tool accepts are listed in the parameter description.`,
      );
    }
    // Each element is length-checked too, so an oversized name cannot ride into the unknown-column echo.
    if (byteLen(v) > MAX_PARAM_BYTES) throw new Error(paramTooLongBody(`${name}[${i}]`, byteLen(v)));
    return v;
  });
}

/** A parameter value as it should appear inside a refusal: quoted when it is text, exact when it is a
 *  number (so NaN and Infinity say which they are). */
function showParamValue(raw: unknown): string {
  if (typeof raw === "string") {
    // Long strings are echoed bounded and the full byte count is stated.
    if (byteLen(raw) <= MAX_ECHO_BYTES) return JSON.stringify(raw);
    const head = boundedEchoHead(raw);
    return `${JSON.stringify(head)} (+${(byteLen(raw) - byteLen(head)).toLocaleString("en-US")} more bytes, ${byteLen(raw).toLocaleString("en-US")} total)`;
  }
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (raw === null) return "null";
  if (Array.isArray(raw)) return `[${raw.map(showParamValue).join(", ")}]`;
  if (typeof raw === "object") return JSON.stringify(raw) ?? "an object";
  return typeof raw;
}

function matchFlagArgs(o: {
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  matchPath?: boolean;
  diacritics?: boolean;
}): string[] {
  const flags: string[] = [];
  if (o.caseSensitive) flags.push("-case");
  if (o.wholeWord) flags.push("-whole-word");
  if (o.matchPath) flags.push("-match-path");
  if (o.diacritics) flags.push("-a");
  // -regex goes LAST: es.exe consumes the following argument as its pattern, so the other flags must precede it.
  if (o.regex) flags.push("-regex");
  return flags;
}

/** Validate sort/order once for every branch: pi does not enforce the schema at runtime, so an unpriced sort could otherwise reach es.exe. The accepted set is closed because property sorts read every match. */
function validateSortOrder(sort: unknown, order: unknown): void {
  if (sort !== undefined && !(SORT_COLUMNS as readonly string[]).includes(sort as string)) {
    throw new Error(
      `sort=${showParamValue(sort)} is not a sort this tool prices: this build sends ` +
      `${SORT_COLUMNS.join(", ")}.
` +
      `es.exe knows more names - run-count, date-run, filelist-filename and any shell property (author, width, ` +
      `bitrate) - and pi does not check the schema at runtime, so the name would reach es.exe. A property sort ` +
      `reads a property for EVERY match before it can return a page, so -n cannot save it: at 324,987 and at ` +
      `3,778,361 entries "-sort author-descending", "-sort width-descending" and "-sort bitrate-descending" each ` +
      `burned the full 30 s and answered nothing (30,009-30,111 ms, twice each at both scales). Sort by name, ` +
      `path, size, extension, date-modified or date-recently-changed instead - those cost tens of ` +
      `milliseconds whatever the ` +
      `query matches - or drop the sort and page through index order.`);
  }
  if (order !== undefined && order !== "ascending" && order !== "descending") {
    throw new Error(
      `order=${showParamValue(order)} is not "ascending" or "descending". es.exe takes only those two ` +
      `suffixes (measured 2026-11-05: "-sort name-bogus" -> "Error 4: Unknown sort: name-bogus", exit 4, while ` +
      `the bare name and a trailing "-" answer as ascending), so nothing else is worth sending.`);
  }
}


export {
  FOREIGN_AT_GREP, FOREIGN_AT_SEARCH, foreignParamNote, GREP_ONLY_PARAMS,
  PER_ENTRY_SORT_COLUMNS, PER_ENTRY_SORT_MAX_ROWS, PER_ENTRY_SORT_MEASURED,
  SEARCH_ONLY_PARAMS, SORT_COLUMNS, OTHER_OWNED_PARAMS, flagParam, intParam,
  matchFlagArgs, showParamValue, stringListParam, stringParam, termArgs,
  validateSortOrder, WHOLE_NUMBER_MAX,
};
