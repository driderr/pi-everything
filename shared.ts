import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const EXTENSION_DIR = __dirname;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const MAX_FETCH = 2000;
const ES_TIMEOUT_MS = 30_000;
// The count and total-size calls run beside the list fetch, so they get a shorter leash than one.
// This number is what their timeout messages quote (round 18 F-18-1: a message that printed the
// 30 s constant for a 15 s call told the agent it had waited twice as long as it did), so it lives
// here instead of as four inline literals no message can follow.
const COUNT_TIMEOUT_MS = 15_000;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
// everything_status budgets. The -version probe is also run synchronously on the spawn path
// (esSupportsArgv), where an unbounded call froze the whole tool for the life of a hung Everything
// app; each of these is quoted by the message that fires when it is reached.
const STATUS_VERSION_TIMEOUT_MS = 5_000;
const STATUS_COUNT_TIMEOUT_MS = 10_000;
const STATUS_FRESH_TIMEOUT_MS = 10_000;
// Per-entry-walk PRICING count (the partner-join row count that prices a property walk); the
// sole non-constant budget left after round 151 F-8 named the folder-size literals.
const WALK_PRICE_TIMEOUT_MS = 5_000;
const WHERE_TIMEOUT_MS = 2_000;
/** Whole seconds for a budget a message names, so a changed constant cannot leave stale text. */
const secs = (ms: number) => `${Math.round(ms / 1000)}s`;
/** Coarse "how long ago", for a message that has to say whether something is new. */
function agoText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  // Floor from here up: this tier can be read as "how stale is the index", where rounding 13 h to
  // "1 day" contradicts a 24 h rule printed beside it (round 22, measured through a stub es.exe).
  // Hours run up to 47 h on purpose, so the days tier opens at "2 days" (pinned by the e2e case);
  // the singular form stays in place for the day the 48 h gate moves.
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"}`;
}


// Hard cap on response text: at 15 KB the plain-path render fit 187 results for
// ancestor:"C:\Program Files" ext:dll on 2026-11-04 (~81 B/path) - above the default 100.
const MAX_OUTPUT_BYTES = 15 * 1024;
// Upper bound on the length of the "[truncated at …]" marker; reserved from
// the byte budget so content + marker never exceeds MAX_OUTPUT_BYTES.
const TRUNCATION_MARKER_RESERVE = 200;

/** Windows command-line ceiling (32,767 chars); `commandLineBytes` bounds the escaped length and this reserve covers the resolved es.exe path. */
const WIN_CMD_LIMIT_BYTES = 32_767;
const CMD_PATH_RESERVE_BYTES = 512;
/** Refuse one caller string above this, before anything is built or spawned; it also bounds verbatim echoes in refusals. */
const MAX_PARAM_BYTES = 32_000;
/** Echo budget for caller text inside an answer; values at or below this print unchanged. */
const MAX_ECHO_BYTES = 2_048;

/** UTF-8 byte length - the unit every ceiling in this file is stated in. */
function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf-8");
}

/** The first `maxBytes` of `value`, never splitting a UTF-8 sequence. */
function headBytes(value: string, maxBytes: number): string {
  const head = Buffer.from(value, "utf-8").subarray(0, maxBytes).toString("utf-8");
  return head.endsWith("\uFFFD") ? head.slice(0, -1) : head;
}

/** The first MAX_ECHO_BYTES of `value`, never splitting a UTF-8 sequence. */
function boundedEchoHead(value: string): string {
  return headBytes(value, MAX_ECHO_BYTES);
}

/** ANSWER echoes are bounded to MAX_ECHO_BYTES; REFUSALS keep caller text verbatim (bounded only by MAX_PARAM_BYTES at input). Short values stay byte-identical. */
function boundedEcho(value: string): string {
  if (byteLen(value) <= MAX_ECHO_BYTES) return value;
  const head = boundedEchoHead(value);
  return `${head}… [+${(byteLen(value) - byteLen(head)).toLocaleString("en-US")} more bytes; this value is ${byteLen(value).toLocaleString("en-US")} bytes total]`;
}
/** One whole-answer note ceiling; notes are cut at the head, and caller text is bounded where it is inserted. */
const MAX_NOTE_BYTES = 8_192;

/** Assembled note-set ceiling, so the row budget never falls below MAX_OUTPUT_BYTES - TRUNCATION_MARKER_RESERVE - this value; the LIST answer appends ELEVEN whole-answer notes and count_only notes are capped at their own sites. */
const MAX_NOTES_TOTAL_BYTES = 12_288;

/** Cap one note and disclose the cut; notes are never deleted. */
function capAnswerNote(note: string): string {
  if (byteLen(note) <= MAX_NOTE_BYTES) return note;
  return `${headBytes(note, MAX_NOTE_BYTES)}… [note cut at ${MAX_NOTE_BYTES.toLocaleString("en-US")} of ${byteLen(note).toLocaleString("en-US")} bytes - it quotes the text you sent, and an answer echoes a full value only up to ${MAX_ECHO_BYTES.toLocaleString("en-US")} bytes]`;
}

/** Cap the assembled note set the same way, disclosing how much was cut. */
function capNotesTotal(notes: string): string {
  if (byteLen(notes) <= MAX_NOTES_TOTAL_BYTES) return notes;
  return `${headBytes(notes, MAX_NOTES_TOTAL_BYTES)}… [notes cut at ${MAX_NOTES_TOTAL_BYTES.toLocaleString("en-US")} of ${byteLen(notes).toLocaleString("en-US")} bytes so the answer itself stayed inside its ${MAX_OUTPUT_BYTES.toLocaleString("en-US")}-byte ceiling]`; // round 155 F-4: also used on count/zero sets, which have no rows; round 180 F-5: the tail no longer cites a row SHARE those shapes never implemented
}

/** Cap notes to a caller-supplied byte budget, counting the disclosure suffix inside it. */
export function capNotesToBudget(notes: string, budget: number): string {
  if (budget <= 0) return "";
  if (byteLen(notes) <= budget) return notes;
  const suffix = `… [notes cut at ${budget.toLocaleString("en-US")} of ${byteLen(notes).toLocaleString("en-US")} bytes so the first line of the answer could print inside its ${MAX_OUTPUT_BYTES.toLocaleString("en-US")}-byte ceiling]`;
  if (byteLen(suffix) >= budget) return headBytes(suffix, budget);
  return `${headBytes(notes, budget - byteLen(suffix))}${suffix}`;
}

/** Which family a rejected string belongs to: `sent` goes on es.exe's command line, `pattern` goes to rg, `path` is a filesystem path. */
type ParamShape = "sent" | "pattern" | "path";

/** Refusal for MAX_PARAM_BYTES: names the limit, avoids everything_status, and prints the command-line reason only for values actually sent to es.exe. */
function paramTooLongBody(name: string, bytes: number, shape: ParamShape = "sent"): string {
  // 32,725 bytes is the observed Windows failure point; it stays below WIN_CMD_LIMIT_BYTES and above this tool's own ceiling.
  const ownCeiling = (WIN_CMD_LIMIT_BYTES - CMD_PATH_RESERVE_BYTES).toLocaleString("en-US");
  const head = `${name} is ${bytes.toLocaleString("en-US")} bytes, over the ${MAX_PARAM_BYTES.toLocaleString("en-US")}-byte limit this tool puts on one value.`;
  if (shape === "pattern") {
    return head
      + ` This tool never starts es.exe with a pattern value - everything_grep passes the pattern as one`
      + ` rg argument while the candidate paths travel on stdin - so this ceiling is the same input limit`
      + ` is the one input limit this tool puts on every string it accepts, and a refusal echoes this value`
      + ` back verbatim, so a pattern this long would be printed whole by every answer and error that names`
      + ` it. Shorten the expression: no scope term makes a regular expression shorter, and one this long is`
      + ` a mistake, not a search.`;
  }
  const commandLine = ` Two facts set it: es.exe is STARTED with this text on its command line, and Windows refuses a command line`
    + ` ${WIN_CMD_LIMIT_BYTES.toLocaleString("en-US")} characters or longer (measured here: an argument set of 32,725 bytes dies with`
    + ` ENAMETOOLONG before es.exe runs, and quoting and escaping add to it), so this tool refuses any call whose`
    + ` arguments would build a command line over ${ownCeiling} bytes - Windows' limit less a`
    + ` ${CMD_PATH_RESERVE_BYTES}-byte reserve for es.exe's own switches and the temp file it writes - and every`
    + ` answer and refusal echoes this value back verbatim.`;
  const advice = shape === "path"
    ? ` Point at the folder you mean: a path has no scope terms to narrow - ancestor:, ext: and size: are query`
      + ` syntax, not path syntax - so a value this long is a mistake, not a folder.`
    : ` Split the search into several narrower calls - a deeper ancestor:, fewer names per call, or a size:/ext:`
      + ` bound - rather than lengthening one.`;
  return head + commandLine + advice;
}

/** Strip Windows extended-length/device prefixes and a trailing dot segment, restoring a bare drive root's separator; string work only. */
export function plainFormOf(p: string): string {
  let out = p;
  if (out.startsWith("\\\\?\\UNC\\")) out = "\\\\" + out.slice(8);
  else if (out.startsWith("\\\\?\\")) out = out.slice(4);
  else if (out.startsWith("\\\\.\\")) out = out.slice(4);
  out = out.replace(/[\\/]+\.[\\/]*$/, "");
  if (/^[A-Za-z]:$/.test(out)) out += "\\";
  return out;
}

/** Generous upper bound on the command line Node builds for these arguments (quotes, backslashes and separators included). */
function commandLineBytes(args: string[]): number {
  let n = Math.max(0, args.length - 1);
  for (const a of args) {
    let quotes = 0;
    let backslashes = 0;
    for (const ch of a) {
      if (ch === '"') quotes++;
      else if (ch === "\\") backslashes++;
    }
    n += byteLen(a) + quotes + backslashes;
    if (a === "" || /["\s]/.test(a)) n += 2;
  }
  return n;
}

// everything_grep — content scan over an Everything-index-selected file list;
// output shapes are byte-compatible with the grep tool's hashline rendering.
const MAX_CANDIDATE_FILES = 2000; // refuse above: caller must narrow the query
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024; // skip files larger than this
const GREP_MAX_MATCHES_PER_FILE = 10; // per-file cap (applied when total > 50)
const GREP_TRUNCATION_THRESHOLD = 50; // per-file cap activates above this total
const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_LIMIT = 500; // everything_grep match ceiling (bounds marker digits too)
// 20 KB (tighter than pi-core's DEFAULT_MAX_BYTES = 50 KB): a single tool response stays small
// (user decision, 2026-09-10) and the scan stops as soon as this budget is
// full — no post-hoc cut of a larger result. See the repo README (project doc).
const GREP_OUTPUT_MAX_BYTES = Math.min(DEFAULT_MAX_BYTES, 20 * 1024);
// Footer appended when any displayed line hit the 500-char cap (parity text
// with pi's builtin grep). 500 = pi's builtin grep per-line threshold
// (GREP_MAX_LINE_LENGTH in pi-core's truncate module; not re-exported from
// the package root, so it is stated literally here).
const LINE_TRUNC_FOOTER = "[Some lines truncated to 500 chars. Use read tool to see full lines]";
/** Reserved suffix budget (limit marker + footer + budget marker) kept out of the row budget so the final answer stays under its cap. */
const GREP_MARKER_RESERVE = 320;

// es 1.5 returns this sentinel for an empty -get-total-size result.
const UINT64_MAX_STR = "18446744073709551615";

// All 55 property column names verified with -add-columns; population is per file kind.
const COLUMN_ALLOWLIST: string[] = [
  "date-created", "date-accessed", "date-changed", "attributes", "extension",
  "run-count", "date-run", "date-recently-changed", "volume-label",
  "hard-link-count", "width", "height", "length", "date-taken", "date-acquired",
  "artist", "album", "title", "comment", "genre", "track", "year", "frame-rate",
  "audio-bitrate", "video-bitrate", "total-bitrate", "audio-channels",
  "audio-sample-rate", "audio-bits-per-sample", "bit-depth", "aspect-ratio",
  "camera-maker", "camera-model", "lens-model", "iso-speed", "f-stop",
  "latitude", "longitude", "people", "tags", "author", "last-author", "software",
  "company", "product-name", "product-version", "version", "kind",
  "content-type", "file-signature", "page-count", "word-count", "line-count",
  "slide-count", "parent-name",
];

// ---------------------------------------------------------------------------
// es.exe runner
// ---------------------------------------------------------------------------

interface EsOutcome {
  stdout: Buffer;
  stderr: Buffer;
  code: number | null;
  spawnError?: Error;
  timedOut?: boolean;
  /** Set on an ABORTED outcome, which is a CALLER cancellation and not an es.exe fault: "beforeStart"
   *  means the signal was already aborted when the call was made, "during" that it fired while es.exe
   *  ran (the child was killed and its partial output discarded). */
  aborted?: "beforeStart" | "during";
  /** Set when this tool refused to spawn at all because the arguments would build too long a command line
   *  (`commandLineBytes` over `WIN_CMD_LIMIT_BYTES - CMD_PATH_RESERVE_BYTES`). Before round 120 the only
   *  report was the OS's own `Could not start es.exe: spawn ENAMETOOLONG. Run everything_status to
   *  diagnose.` - a raw string that named no limit and pointed at a tool which cannot see one. */
  argvTooLong?: { bytes: number; limit: number };
  /** Set when this tool refused to spawn because the arguments carried a control switch (`-exit` and
   *  friends). Like `argvTooLong` this is a refusal by THIS tool, not an es.exe fault: es.exe never
   *  started, so the message must not read like a broken installation. */
  controlSwitches?: string[];
  /** The budget the call was given; set only on a timed-out outcome, so error text
   *  can name the wait that actually happened (count calls get 15 s, list fetches 30 s). */
  timeoutMs?: number;
}


/** Byte formatter for measured figures (1024-based, whole at >=100, one decimal below). Not interchangeable with pi's formatSize. */
export function fmtBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** Accept a bare integer count; anything else means unanswered (null), not zero. */
export function parseCountAnswer(raw: string): number | null {
  const t = raw.trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}


// ---------------------------------------------------------------------------
// Tool answer/details builders
// ---------------------------------------------------------------------------
function textAnswer<T>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}


export {
  agoText, boundedEcho, boundedEchoHead, byteLen, capAnswerNote,
  capNotesTotal, COLUMN_ALLOWLIST, commandLineBytes, CMD_PATH_RESERVE_BYTES,
  COUNT_TIMEOUT_MS, DEFAULT_LIMIT, ES_TIMEOUT_MS, GREP_DEFAULT_LIMIT,
  GREP_MARKER_RESERVE, GREP_MAX_LIMIT, GREP_MAX_MATCHES_PER_FILE,
  GREP_OUTPUT_MAX_BYTES, GREP_TRUNCATION_THRESHOLD, headBytes, LINE_TRUNC_FOOTER,
  MAX_CANDIDATE_FILES, MAX_ECHO_BYTES, MAX_FETCH, MAX_GREP_FILE_BYTES, MAX_LIMIT,
  MAX_NOTE_BYTES, MAX_NOTES_TOTAL_BYTES, MAX_OUTPUT_BYTES, MAX_PARAM_BYTES,
  paramTooLongBody, secs, STALE_AFTER_MS, STATUS_COUNT_TIMEOUT_MS,
  STATUS_FRESH_TIMEOUT_MS, STATUS_VERSION_TIMEOUT_MS, TRUNCATION_MARKER_RESERVE,
  UINT64_MAX_STR, WALK_PRICE_TIMEOUT_MS, WHERE_TIMEOUT_MS, WIN_CMD_LIMIT_BYTES, textAnswer,
};
export type { EsOutcome, ParamShape };
