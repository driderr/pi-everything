import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_LINES, formatSize, truncateHead, truncateLine,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { escapeControlCharsForDisplay, formatAnchoredLine } from "./grep-core";
import {
  COUNT_TIMEOUT_MS, EXTENSION_DIR, GREP_DEFAULT_LIMIT, GREP_MARKER_RESERVE,
  MAX_GREP_FILE_BYTES, GREP_MAX_LIMIT, GREP_MAX_MATCHES_PER_FILE, GREP_OUTPUT_MAX_BYTES,
  GREP_TRUNCATION_THRESHOLD, LINE_TRUNC_FOOTER, MAX_CANDIDATE_FILES, MAX_ECHO_BYTES,
  MAX_PARAM_BYTES, STATUS_VERSION_TIMEOUT_MS, boundedEcho, byteLen, capAnswerNote, headBytes,
  parseCountAnswer, textAnswer,
} from "./shared";
import {
  FOREIGN_AT_GREP, SEARCH_ONLY_PARAMS, WHOLE_NUMBER_MAX, flagParam, foreignParamNote,
  intParam, stringParam, termArgs,
} from "./params";
import { splitQueryTerms } from "./query-ir";
import {
  backslashRootNote, capRefusalFigure, defaultScopeNote, esFailureMessage,
  narrowTheQueryAdvice, orphanDropSentence, orphanPipeReport, orScopeNote, parenZeroNote,
  queryAsksRegex,
} from "./notes";
import { fetchEsList, runEs } from "./es-list";

// ---------------------------------------------------------------------------
// ripgrep >= 16 scanning backend (stdin path lists via --in0 -)
// ---------------------------------------------------------------------------
const RG_MIN_VERSION = "16.0.0";
type RgSource = "env" | "bundled" | "path";
interface ResolvedRg {
  command: string;
  source: RgSource;
}
let resolvedRg: ResolvedRg | null = null;

/** Resolve the rg executable: explicit env override, npm-bundled binary, then PATH. */
function resolveRipgrep(): ResolvedRg {
  if (resolvedRg) return resolvedRg;
  const envPath = (process.env.PI_EVERYTHING_RG ?? "").trim();
  if (envPath !== "") {
    resolvedRg = { command: envPath, source: "env" };
    return resolvedRg;
  }
  const bundled = join(EXTENSION_DIR, "bin", `win32-${process.arch}`, "rg.exe");
  if (existsSync(bundled)) {
    resolvedRg = { command: bundled, source: "bundled" };
    return resolvedRg;
  }
  resolvedRg = { command: "rg", source: "path" };
  return resolvedRg;
}

function rgSourceLabel(r: ResolvedRg): string {
  if (r.source === "env") return `PI_EVERYTHING_RG (${r.command})`;
  if (r.source === "bundled") return `bundled rg (${r.command})`;
  return "rg found on PATH";
}

const RG_INSTALL_HINT =
  "Install ripgrep >= 16.0.0 with `winget install --id BurntSushi.ripgrep.MSVC --exact` or " + "`choco install ripgrep`, or download the Windows zip from " +
  "https://github.com/BurntSushi/ripgrep/releases/tag/16.0.0 and make its rg.exe the one PATH " + "resolves (or set PI_EVERYTHING_RG to its full path). If `where rg` still shows pi's managed " +
  "old rg.exe first, replace that binary or move the 16.x folder earlier on PATH.";
let rgRequirementError: string | null | undefined;

function requireRipgrep(): void {
  if (rgRequirementError !== undefined) {
    if (rgRequirementError !== null) throw new Error(rgRequirementError);
    return;
  }
  const cand = resolveRipgrep();
  const label = rgSourceLabel(cand);
  let problem: string | null = null;
  try {
    const r = spawnSync(cand.command, ["--version"], {
      encoding: "utf-8",
      windowsHide: true,
      timeout: STATUS_VERSION_TIMEOUT_MS,
    });
    const m = /^ripgrep (\d+\.\d+\.\d+)/m.exec(String(r.stdout ?? ""));
    if (r.error) {
      problem = `everything_grep requires ripgrep >= ${RG_MIN_VERSION} for stdin path lists (--in0), ` + `but ${label} could not start: ${r.error.message}. ${RG_INSTALL_HINT}`;
    } else if (r.status !== 0 || !m) {
      problem = `everything_grep requires ripgrep >= ${RG_MIN_VERSION} for stdin path lists (--in0), ` + `but ${label} ${r.status !== 0 ? `exited ${r.status}` : "answered no version line"}. ${RG_INSTALL_HINT}`;
    } else {
      const [maj, min] = m[1].split(".").map(Number);
      if (!(maj > 16 || (maj === 16 && min >= 0))) {
        problem = `everything_grep requires ripgrep >= ${RG_MIN_VERSION} for stdin path lists (--in0); ` + `${label} is ${m[1]}. ${RG_INSTALL_HINT}`;
      }
    }
  } catch (err) {
    problem = `everything_grep requires ripgrep >= ${RG_MIN_VERSION}, but probing ${label} failed: ` + `${err instanceof Error ? err.message : String(err)}. ${RG_INSTALL_HINT}`;
  }
  rgRequirementError = problem;
  if (problem !== null) throw new Error(problem);
}

// Pattern validation is a separate rg startup from the scan. Keep a small bounded
// cache keyed by the pattern text; ignoreCase/literal do not change regex compilation.
const RG_PATTERN_CACHE_MAX_ENTRIES = 64;
const RG_PATTERN_CACHE_MAX_BYTES = 256 * 1024;
type RipgrepPatternOutcome = { ok: true } | { ok: false; detail: string };
const validatedRipgrepPatterns = new Map<string, RipgrepPatternOutcome>();
let validatedRipgrepPatternBytes = 0;

function invalidRipgrepPatternError(pattern: string, detail: string): Error {
  return new Error(
    `Invalid pattern: ${pattern} — ${detail}. Patterns use ripgrep's default regex dialect; ` +
      "pass literal=true to search this text literally.",
  );
}

function cacheRipgrepPatternOutcome(pattern: string, outcome: RipgrepPatternOutcome): void {
  const bytes = byteLen(pattern);
  if (bytes > RG_PATTERN_CACHE_MAX_BYTES) return;
  if (validatedRipgrepPatterns.has(pattern)) {
    validatedRipgrepPatterns.delete(pattern);
    validatedRipgrepPatternBytes -= bytes;
  }
  validatedRipgrepPatterns.set(pattern, outcome);
  validatedRipgrepPatternBytes += bytes;
  while (
    validatedRipgrepPatterns.size > RG_PATTERN_CACHE_MAX_ENTRIES ||
    validatedRipgrepPatternBytes > RG_PATTERN_CACHE_MAX_BYTES
  ) {
    const oldest = validatedRipgrepPatterns.keys().next().value;
    if (oldest === undefined) break;
    validatedRipgrepPatterns.delete(oldest);
    validatedRipgrepPatternBytes -= byteLen(oldest);
  }
}

function validateRipgrepPattern(pattern: string): void {
  const cached = validatedRipgrepPatterns.get(pattern);
  if (cached) {
    if (!cached.ok) throw invalidRipgrepPatternError(pattern, cached.detail);
    return;
  }
  const r = spawnSync(resolveRipgrep().command, ["--no-config", "--json", "-e", pattern], {
    input: "",
    encoding: "utf-8",
    windowsHide: true,
    timeout: STATUS_VERSION_TIMEOUT_MS,
  });
  if (r.error) {
    throw new Error(`Could not start rg: ${r.error.message}. Install/upgrade ripgrep >= ${RG_MIN_VERSION}.`);
  }
  if (r.status !== 0 && r.status !== 1) {
    const detail = String(r.stderr ?? "").trim() || `rg rejected the pattern (exit ${r.status})`;
    cacheRipgrepPatternOutcome(pattern, { ok: false, detail });
    throw invalidRipgrepPatternError(pattern, detail);
  }
  cacheRipgrepPatternOutcome(pattern, { ok: true });
}

function probeFileForRg(abs: string, size: number): { utf16: boolean; trailingNewline: boolean; tailZero: boolean } {
  let fd: number | null = null;
  try {
    fd = openSync(abs, "r");
    const head = Buffer.alloc(2);
    const hn = size >= 2 ? readSync(fd, head, 0, 2, 0) : 0;
    const le = hn === 2 && head[0] === 0xff && head[1] === 0xfe;
    const be = hn === 2 && head[0] === 0xfe && head[1] === 0xff;
    const utf16 = le || be;
    const tail = Buffer.alloc(2);
    const take = Math.min(2, size);
    const tn = take > 0 ? readSync(fd, tail, 0, take, size - take) : 0;
    let trailingNewline = false;
    let tailZero = false;
    if (utf16) {
      if (tn === 2) {
        trailingNewline = le
          ? tail[0] === 0x0a && tail[1] === 0x00
          : tail[0] === 0x00 && tail[1] === 0x0a;
      }
    } else {
      trailingNewline = tn > 0 && tail[tn - 1] === 0x0a;
      tailZero = tn > 0 && tail[tn - 1] === 0x00;
    }
    return { utf16, trailingNewline, tailZero };
  } catch {
    return { utf16: false, trailingNewline: false, tailZero: false };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

interface RgJsonField {
  text?: unknown;
  bytes?: unknown;
}

type RgJsonEvent =
  | { type: "begin"; data?: { path?: RgJsonField } }
  | { type: "match" | "context"; data?: { line_number?: unknown; lines?: RgJsonField } }
  | { type: "end"; data?: { binary_offset?: unknown; stats?: { bytes_searched?: unknown } } }
  | { type: "summary"; data?: { stats?: { bytes_searched?: unknown } } };

function parseRgJsonEvent(raw: string): RgJsonEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    if (typeof (parsed as { type?: unknown }).type !== "string") return null;
    return parsed as RgJsonEvent;
  } catch {
    return null;
  }
}

function rgFieldText(field: RgJsonField | undefined): string {
  if (typeof field?.text === "string") return field.text;
  if (typeof field?.bytes === "string") return Buffer.from(field.bytes, "base64").toString("utf-8");
  return "";
}

/** Decode an rg JSON line field and strip the line's trailing CR/LF. */
function lineTextFromField(field: RgJsonField | undefined): string {
  let lineText = rgFieldText(field);
  if (lineText.endsWith("\n")) lineText = lineText.slice(0, -1);
  if (lineText.endsWith("\r")) lineText = lineText.slice(0, -1);
  return lineText;
}

interface RgScanOptions {
  pattern: string;
  literal: boolean;
  ignoreCase: boolean;
  context: number;
  summaryMode: boolean;
  signal: AbortSignal | undefined;
}

interface RgFileScanOptions extends RgScanOptions {
  maxCount: number;
  fileSize: number;
}

interface RgBatchOptions extends RgScanOptions {
  maxCount: number;
}

interface RgFileScan {
  status: "ok" | "binary" | "missing" | "unreadable";
  matches: number[];
  lines: string[];
  transcoded: boolean;
}

function rgArgs(opts: RgScanOptions, maxCount: number): string[] {
  return [
    "--no-config", "--json", "--threads", "1", "--max-depth", "0", "--in0", "-",
    "--max-count", String(Math.max(1, maxCount)),
    ...(opts.literal ? ["-F"] : []),
    ...(opts.ignoreCase ? ["-i"] : []),
    ...(opts.context > 0 ? ["--context", String(opts.context)] : []),
    "-e", opts.pattern,
  ];
}

const RG_MISSING_STDERR_RE = /No such file or directory|The system cannot find the file|os error 2/i;
const RG_UNREADABLE_STDERR_RE =
  /Permission denied|Access is denied|os error 5|being used by another process|used by another process|os error 32|cannot access the file/i;

function rgIoFailureStatus(stderrText: string): "missing" | "unreadable" | null {
  if (RG_MISSING_STDERR_RE.test(stderrText)) return "missing";
  if (RG_UNREADABLE_STDERR_RE.test(stderrText)) return "unreadable";
  return null;
}

function isKnownRgIoError(stderrText: string): boolean {
  const lines = stderrText.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.length > 0 && lines.every((l) => RG_MISSING_STDERR_RE.test(l) || RG_UNREADABLE_STDERR_RE.test(l));
}

function binaryFromProbeAndStats(
  probe: { utf16: boolean; tailZero: boolean },
  fileSize: number,
  matchCount: number,
  summaryBytes: number | null,
  binaryOffset: boolean,
): boolean {
  if (binaryOffset || probe.tailZero) return true;
  return matchCount === 0 && !probe.utf16 && fileSize > 0 && summaryBytes !== null && summaryBytes < fileSize;
}

function finalizeRgLines(
  lines: string[],
  maxSeen: number,
  trailingNewline: boolean,
  summaryMode: boolean,
): string[] {
  if (summaryMode) return [];
  lines.length = Math.max(lines.length, trailingNewline ? maxSeen + 1 : maxSeen);
  return lines;
}

async function runRipgrepFile(abs: string, opts: RgFileScanOptions): Promise<RgFileScan> {
  if (opts.signal?.aborted) throw new Error("Cancelled by the caller: this call was aborted before rg was started, so nothing was searched.");
  const probe = probeFileForRg(abs, opts.fileSize);
  const args = rgArgs(opts, opts.maxCount);
  return await new Promise<RgFileScan>((resolve, reject) => {
    const child = spawn(resolveRipgrep().command, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const errBuf: Buffer[] = [];
    let aborted = false;
    let settled = false;
    const onAbort = () => {
      aborted = true;
      child.kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    child.on("error", (err) => finish(() => reject(new Error(`Could not start rg: ${err.message}`))));
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => errBuf.push(d));
    child.stdin.on("error", () => { /* rg may close stdin after its own error */ });
    child.stdin.end(Buffer.from(abs + "\0", "utf8"));
    child.on("close", (code) => {
      if (aborted || opts.signal?.aborted) return finish(() => reject(new Error("Cancelled by the caller: this call was aborted while rg was running, so its child was stopped and no answer was read.")));
      const stderrText = Buffer.concat(errBuf).toString("utf-8").trim();
      if (code === null || code === 2) {
        const failure = rgIoFailureStatus(stderrText);
        if (failure === "missing")
          return finish(() => resolve({ status: "missing", matches: [], lines: [], transcoded: false }));
        if (failure === "unreadable")
          return finish(() => resolve({ status: "unreadable", matches: [], lines: [], transcoded: false }));
        return finish(() => reject(new Error(`rg failed for ${abs}: ${stderrText || `exit ${code}`}`)));
      }
      const text = Buffer.concat(out).toString("utf-8");
      const lines: string[] = [];
      const matches: number[] = [];
      let binaryOffset = false;
      let maxSeen = 0;
      let summaryBytes: number | null = null;
      for (const raw of text.split("\n")) {
        if (!raw) continue;
        const ev = parseRgJsonEvent(raw);
        if (!ev) continue;
        if (ev.type === "match" || ev.type === "context") {
          const ln = Number(ev.data?.line_number);
          if (!Number.isInteger(ln) || ln < 1) continue;
          const lineText = lineTextFromField(ev.data?.lines);
          if (!opts.summaryMode) lines[ln - 1] = lineText;
          if (ln > maxSeen) maxSeen = ln;
          if (ev.type === "match" && matches.length < opts.maxCount) matches.push(ln);
        } else if (ev.type === "end") {
          const bo = ev.data?.binary_offset;
          if (bo !== null && bo !== undefined) binaryOffset = true;
        } else if (ev.type === "summary") {
          const bs = ev.data?.stats?.bytes_searched;
          if (typeof bs === "number") summaryBytes = bs;
        }
      }
      if (binaryFromProbeAndStats(probe, opts.fileSize, matches.length, summaryBytes, binaryOffset)) {
        return finish(() => resolve({ status: "binary", matches: [], lines: [], transcoded: false }));
      }
      return finish(() => resolve({
        status: "ok",
        matches,
        lines: finalizeRgLines(lines, maxSeen, probe.trailingNewline, opts.summaryMode),
        transcoded: probe.utf16,
      }));
    });
  });
}

type RgPreStatus = "dir" | "big" | "missing" | "unreadable";
interface CandidateClass {
  status?: RgPreStatus;
  size: number;
}

interface RgBatchItem {
  index: number;
  abs: string;
  size: number;
}

interface RgBatchCallbacks {
  onPre(index: number, status: RgPreStatus): void;
  onScan(index: number, scan: RgFileScan): boolean;
  fallback(index: number, item: RgBatchItem): Promise<RgFileScan>;
  remainingMatches(): number;
}

/**
 * Scan several candidates with one long-lived rg process over stdin.
 * `items` holds the eligible candidates in ascending file-index order;
 * `preClasses` spans every candidate so skipped rows are applied in order.
 * Paths are fed over stdin with `--threads 1` for deterministic event order;
 * the per-file fallback runs only for paths rg could not open.
 */
async function runRipgrepBatch(
  preClasses: CandidateClass[],
  items: RgBatchItem[],
  opts: RgBatchOptions,
  callbacks: RgBatchCallbacks,
): Promise<void> {
  if (opts.signal?.aborted) throw new Error("Cancelled by the caller: this call was aborted before rg was started, so nothing was searched.");
  const itemByIndex = new Map<number, RgBatchItem>();
  const pathIndex = new Map<string, number>();
  const normIndex = new Map<string, number>();
  const normPath = (p: string) => p.replace(/\//g, "\\").toLowerCase();
  for (const it of items) {
    itemByIndex.set(it.index, it);
    pathIndex.set(it.abs, it.index);
    normIndex.set(normPath(it.abs), it.index);
  }
  const child = spawn(resolveRipgrep().command, rgArgs(opts, opts.maxCount), { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const errBuf: Buffer[] = [];
  let aborted = false;
  let spawnError: Error | null = null;
  let closeCode: number | null = null;
  const closedP = new Promise<void>((resolve) => {
    child.once("error", (err) => { spawnError = err; resolve(); });
    child.once("close", (code) => { closeCode = code; resolve(); });
  });
  const onAbort = () => { aborted = true; child.kill(); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  child.stderr.on("data", (d: Buffer) => errBuf.push(d));
  child.stdin.on("error", () => { /* rg may close stdin after its own error */ });
  child.stdin.end(Buffer.from(items.map((it) => it.abs).join("\0") + "\0", "utf8"));
  let cursor = 0;
  let stop = false;
  let current: null | {
    idx: number; size: number; probe: ReturnType<typeof probeFileForRg>; lines: string[]; matches: number[];
    maxSeen: number; binaryOffset: boolean; summaryBytes: number | null; allowed: number;
    limitLine: number; limitReached: boolean;
  } = null;
  const advanceTo = async (target: number): Promise<void> => {
    while (cursor < target && !stop && !aborted && !spawnError) {
      const i = cursor;
      const cls = preClasses[i];
      if (!cls) { cursor++; continue; }
      if (cls.status) {
        callbacks.onPre(i, cls.status);
        cursor++;
        continue;
      }
      const item = itemByIndex.get(i);
      cursor++;
      if (!item) continue;
      const scan = await callbacks.fallback(i, item);
      if (callbacks.onScan(i, scan)) stop = true;
    }
  };
  const finishCurrent = (): void => {
    if (!current) return;
    const c = current;
    current = null;
    const probe = c.probe;
    if (binaryFromProbeAndStats(probe, c.size, c.matches.length, c.summaryBytes, c.binaryOffset)) {
      if (callbacks.onScan(c.idx, { status: "binary", matches: [], lines: [], transcoded: false })) stop = true;
      return;
    }
    const scan: RgFileScan = {
      status: "ok",
      matches: c.matches,
      lines: finalizeRgLines(c.lines, c.maxSeen, probe.trailingNewline, opts.summaryMode),
      transcoded: probe.utf16,
    };
    if (callbacks.onScan(c.idx, scan)) stop = true;
  };
  const startFile = (idx: number): void => {
    const item = itemByIndex.get(idx);
    if (!item) return;
    current = {
      idx,
      size: item.size,
      probe: probeFileForRg(item.abs, item.size),
      lines: [],
      matches: [],
      maxSeen: 0,
      binaryOffset: false,
      summaryBytes: null,
      allowed: Math.max(0, callbacks.remainingMatches()),
      limitLine: 0,
      limitReached: false,
    };
    cursor = idx + 1;
  };
  const processEvent = async (ev: RgJsonEvent): Promise<void> => {
    if (ev.type === "begin") {
      const p = rgFieldText(ev.data?.path);
      const idx = pathIndex.get(p) ?? normIndex.get(normPath(p));
      if (idx === undefined || idx < cursor) return;
      if (current) {
        finishCurrent();
        if (stop) return;
      }
      await advanceTo(idx);
      if (stop || aborted || spawnError || idx < cursor) return;
      startFile(idx);
      return;
    }
    if (ev.type === "match" || ev.type === "context") {
      if (!current) return;
      const ln = Number(ev.data?.line_number);
      if (!Number.isInteger(ln) || ln < 1) return;
      if (current.limitReached) {
        // A per-file --max-count stop would emit at most `context` rows after the
        // limit match; rg may label matching rows among them as match events.
        if (ln > current.limitLine + opts.context) {
          finishCurrent();
          return;
        }
        const lineText = lineTextFromField(ev.data?.lines);
        if (!opts.summaryMode) current.lines[ln - 1] = lineText;
        if (ln > current.maxSeen) current.maxSeen = ln;
        if (ln >= current.limitLine + opts.context) finishCurrent();
        return;
      }
      const lineText = lineTextFromField(ev.data?.lines);
      if (!opts.summaryMode) current.lines[ln - 1] = lineText;
      if (ln > current.maxSeen) current.maxSeen = ln;
      if (ev.type === "match" && current.matches.length < current.allowed) {
        current.matches.push(ln);
        if (current.matches.length >= current.allowed) {
          current.limitReached = true;
          current.limitLine = ln;
          if (opts.context === 0) finishCurrent();
        }
      }
      return;
    }
    if (ev.type === "end") {
      if (!current) return;
      const bo = ev.data?.binary_offset;
      if (bo !== null && bo !== undefined) current.binaryOffset = true;
      const bs = ev.data?.stats?.bytes_searched;
      if (typeof bs === "number") current.summaryBytes = bs;
      finishCurrent();
    }
  };
  let streamError: Error | null = null;
  const decoder = new StringDecoder("utf8");
  let pending = "";
  try {
    for await (const chunk of child.stdout) {
      if (stop || aborted || spawnError) break;
      pending += decoder.write(chunk as Buffer);
      let nl: number;
      while ((nl = pending.indexOf("\n")) >= 0) {
        const rawLine = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (!rawLine) continue;
        const ev = parseRgJsonEvent(rawLine);
        if (!ev) continue;
        await processEvent(ev);
        if (stop || aborted || spawnError) break;
      }
      if (stop || aborted || spawnError) break;
    }
    if (!stop && !aborted && !spawnError) {
      pending += decoder.end();
      if (pending.trim()) {
        try {
          const ev = parseRgJsonEvent(pending);
          if (ev) await processEvent(ev);
        } catch { /* partial trailing line */ }
      }
    }
  } catch (err) {
    streamError = err instanceof Error ? err : new Error(String(err));
  }
  if (stop || aborted || spawnError) child.kill();
  await closedP;
  opts.signal?.removeEventListener("abort", onAbort);
  if (aborted || opts.signal?.aborted) throw new Error("Cancelled by the caller: this call was aborted while rg was running, so its child was stopped and no answer was read.");
  if (spawnError) throw new Error(`Could not start rg: ${(spawnError as unknown as Error).message}`);
  if (streamError) throw streamError;
  const unfinished = current as unknown as { idx: number } | null;
  if (!stop && unfinished) {
    current = null;
    const item = itemByIndex.get(unfinished.idx);
    if (item) {
      const scan = await callbacks.fallback(unfinished.idx, item);
      if (callbacks.onScan(unfinished.idx, scan)) stop = true;
    }
  }
  if (!stop) {
    await advanceTo(preClasses.length);
    if (stop) child.kill();
  }
  const stderrText = Buffer.concat(errBuf).toString("utf-8").trim();
  if (!stop && (closeCode === null || closeCode === 2)) {
    if (!isKnownRgIoError(stderrText)) throw new Error(`rg failed: ${stderrText || `exit ${closeCode}`}`);
  }
  if (!stop && closeCode !== null && closeCode !== 0 && closeCode !== 1 && closeCode !== 2) {
    throw new Error(`rg failed: ${stderrText || `exit ${closeCode}`}`);
  }
}

// ---------------------------------------------------------------------------
// everything_grep — render helpers (byte-compatible with the grep tool)
// ---------------------------------------------------------------------------

/**
 * Display path relative to the session cwd (slash/case-insensitive on
 * Windows); the absolute path when the file is outside cwd.
 */
function displayPathFor(abs: string, cwd: string): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(abs);
  const c = norm(cwd);
  if (c.length > 0 && a.toLowerCase().startsWith(c.toLowerCase() + "/")) {
    return a.slice(c.length + 1);
  }
  return abs;
}

interface GrepRenderGroup {
  displayPath: string;
  absolutePath: string;
  matchCount: number; // pre per-file-cap
  lines: string[] | null; // file lines (line n = lines[n-1])
  transcoded: boolean; // render rows anchor-less (UTF-16 transcode; see the render site)
  matches: number[]; // 1-based line numbers
}

/**
 * One file's rendered entries. Two passes, mirroring the grep tool's pipeline:
 * pass 1 = context union + sorted + `--` gap separators (dedup semantics: a
 * line that is both match and context renders as a match); pass 2 = optional
 * per-file cap: at most 10 matches per file, dropped matches marked by
 * `... +K more matches`. The cap applies when the match total INCLUDING this
 * file's own matches exceeds 50 (decided per-file at render time — see the
 * scan loop). Displayed lines are capped at 500 chars (pi's builtin grep
 * parity, truncateLine); the anchor hash is always of the FULL line.
 */
function renderGrepGroupEntries(
  group: GrepRenderGroup,
  context: number,
  applyPerFileCap: boolean,
): { lines: string[]; truncated: boolean[] } {
  const lines = group.lines ?? [];
  const matchSet = new Set(group.matches);

  // Union of [m-context, m+context] over all matches: sort and merge the intervals BEFORE walking,
  // so a huge context value costs one pass over the file rather than one pass per match.
  const ranges: Array<[number, number]> = [];
  for (const m of group.matches) {
    const lo = Math.max(1, m - context);
    const hi = Math.min(lines.length, m + context);
    if (lo <= hi) ranges.push([lo, hi]);
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lineNums: number[] = [];
  for (const [lo0, hi0] of ranges) {
    let lo = lo0;
    const hi = hi0;
    if (lineNums.length > 0 && lo <= lineNums[lineNums.length - 1] + 1) {
      const last = lineNums[lineNums.length - 1];
      if (hi <= last) continue;
      lo = last + 1;
    }
    for (let l = lo; l <= hi; l++) lineNums.push(l);
  }

  type Entry =
    | { kind: "separator" }
    | { kind: "match" | "context"; ln: number };
  const entries: Entry[] = [];
  for (let i = 0; i < lineNums.length; i++) {
    if (i > 0 && lineNums[i] > lineNums[i - 1] + 1) entries.push({ kind: "separator" });
    entries.push({ kind: matchSet.has(lineNums[i]) ? "match" : "context", ln: lineNums[i] });
  }

  let matchesSeen = 0;
  let dropped = 0;
  const out: string[] = [];
  const truncated: boolean[] = []; // parallel to out (false on separators)
  for (const e of entries) {
    if (e.kind === "match") {
      matchesSeen++;
      if (applyPerFileCap && matchesSeen > GREP_MAX_MATCHES_PER_FILE) {
        dropped++;
        continue; // drop this match and everything after it
      }
    } else if (applyPerFileCap && matchesSeen > GREP_MAX_MATCHES_PER_FILE) {
      continue;
    }
    if (e.kind === "separator") {
      out.push("--");
      truncated.push(false);
      continue;
    }
    const content = lines[e.ln - 1] ?? "";
    const marker = e.kind === "match" ? ">>" : "  ";
    // Display cap (parity with pi's builtin grep): first 500 chars +
    // "... [truncated]". The anchor hash stays on the FULL line so
    // hashline-anchored edits keep operating on complete content.
    const { text: display, wasTruncated } = truncateLine(content);
    truncated.push(wasTruncated);
    // Anchors are printed only where pi's read hashes the same decoded row; UTF-16 is scanned but rendered anchor-less in pi's ripgrep form. Control chars are escaped on this path too.
    const rendered = escapeControlCharsForDisplay(display);
    out.push(
      group.transcoded
        ? e.kind === "match"
          ? `${group.displayPath}:${e.ln}: ${rendered}`
          : `${group.displayPath}-${e.ln}- ${rendered}`
        : `${group.displayPath}:${marker}${formatAnchoredLine(e.ln, content, display)}`,
    );
  }
  if (dropped > 0) out.push(`... +${dropped} more matches`);
  return { lines: out, truncated };
}


function fitGrepGroupLines(
  groupLines: string[], lineFlags: boolean[], room: number,
): { kept: string[]; bytes: number; cutLines: number; hitBudget: boolean; truncated: boolean } {
  const kept: string[] = [];
  let bytes = 0, hitBudget = false, cutLines = 0, truncated = false;
  for (let i = 0; i < groupLines.length; i++) {
    const next = bytes + Buffer.byteLength(groupLines[i], "utf8") + 1;
    if (next > room) {
      hitBudget = true;
      cutLines = Math.max(0, groupLines.length - i);
      break;
    }
    kept.push(groupLines[i]);
    bytes = next;
    if (lineFlags[i]) truncated = true;
  }
  while (kept.length > 1 && kept[kept.length - 1] === "--") {
    kept.pop();
    bytes -= Buffer.byteLength("--", "utf8") + 1;
    cutLines++;
  }
  return { kept, bytes, cutLines, hitBudget, truncated };
}

type GrepDetails = {
  pattern: string; query: string | null; esQuery: string; candidatesTotal: number | null;
  candidatesScanned: number; candidatesNotScanned: number; matches: number; files: number;
  skippedBinary: number; skippedMissing: number; skippedUnreadable: number; skippedDir: number;
  skippedBig: number; perFileCapApplied: boolean; budgetStopped: boolean;
  answerCapTrimmedFiles: number; answerCapTrimmedLines: number; budgetCutLines: number;
  budgetDroppedGroups: number;
};

function grepDetails(
  d: Pick<GrepDetails, "pattern" | "query" | "esQuery" | "candidatesTotal"> & Partial<GrepDetails>,
): GrepDetails {
  return {
    pattern: d.pattern, query: d.query, esQuery: d.esQuery, candidatesTotal: d.candidatesTotal,
    candidatesScanned: d.candidatesScanned ?? 0, candidatesNotScanned: d.candidatesNotScanned ?? 0,
    matches: d.matches ?? 0, files: d.files ?? 0, skippedBinary: d.skippedBinary ?? 0,
    skippedMissing: d.skippedMissing ?? 0, skippedUnreadable: d.skippedUnreadable ?? 0,
    skippedDir: d.skippedDir ?? 0, skippedBig: d.skippedBig ?? 0,
    perFileCapApplied: d.perFileCapApplied ?? false, budgetStopped: d.budgetStopped ?? false,
    answerCapTrimmedFiles: d.answerCapTrimmedFiles ?? 0,
    answerCapTrimmedLines: d.answerCapTrimmedLines ?? 0,
    budgetCutLines: d.budgetCutLines ?? 0, budgetDroppedGroups: d.budgetDroppedGroups ?? 0,
  };
}


function capRescueAccounting(list: { total: number | null }, candidateList: { total: number | null }, matchedRows: number, folderRows: number, fileRows: number, narrowedFiles: number, capBase: string): { note: string; info: { rows: number; folders: number; files: number; countsKnown: boolean } } {
  const note =
    (list.total != null
      ? `the query matched ${matchedRows.toLocaleString("en-US")} rows`
      : `the query matched at least ${(MAX_CANDIDATE_FILES + 1).toLocaleString("en-US")} rows (this ` + `answer's row fetch stops at that ceiling, so its row figure is a floor, not a count)`) +
    // F-195-04: "N of them" is a partitive, so it only holds when the row figure above is a COUNT. In
    // the no-row-count state that figure is this answer's fetch floor, and a whole-population folder
    // count can sit ABOVE it (a 2,001-row floor beside a folder probe of 99,854), so the folder number
    // prints as its own count and says why it does not fit inside the floor.
    `, over the ${MAX_CANDIDATE_FILES}-file cap, because ` + (list.total != null
      ? `${folderRows.toLocaleString("en-US")} of them ` +
        // F-194-3: the family inflects everywhere else (`1 folder row`, `1 candidate file NOT searched`);
        // driven 2026-11-07, a 2,000-file + 1-folder scope printed "1 of them are folder rows".
        `${folderRows === 1 ? "is a folder row" : "are folder rows"}`
      : `the folder probe for this query counts ` + `${folderRows.toLocaleString("en-US")} folder rows (its own count over the whole population, ` + `so it can exceed the row floor above, which is a fetch ceiling)`) +
    "; grep never opens those, so " + (candidateList.total != null
      ? `this answer's candidate list is the ${narrowedFiles.toLocaleString("en-US")} file ` + `row${narrowedFiles === 1 ? "" : "s"}` + (narrowedFiles === fileRows
          ? ""
          : ` (the narrowed list's own count; the row and folder figures above came from two earlier ` + `counts of a live index, whose difference is ${fileRows.toLocaleString("en-US")})`)
      : `this answer's candidate list is FILE rows only, and this query's file-only count is not ` + `askable (details.candidatesTotal is null), so no file figure is claimed here`) +
    `. Candidate list: ${boundedEcho(capBase)} !attributes:d`;
  return { note, info: { rows: matchedRows, folders: folderRows, files: narrowedFiles, countsKnown: list.total != null && candidateList.total != null, } };
}

/** Stat/lstat pre-classification: folders, oversized files, vanished rows and refused reads stay distinct. */
function classifyCandidate(f: { abs: string }): CandidateClass {
  try {
    const st = statSync(f.abs);
    if (st.isDirectory()) return { status: "dir", size: 0 };
    return st.size > MAX_GREP_FILE_BYTES ? { status: "big", size: 0 } : { size: st.size };
  } catch (statErr) {
    try {
      const lst = lstatSync(f.abs);
      if (lst.isSymbolicLink() || lst.isDirectory()) return { status: "dir", size: 0 };
    } catch { /* no lstat either - the stat error's own code decides below */ }
    const statCode = (statErr as NodeJS.ErrnoException)?.code;
    return { status: statCode && statCode !== "ENOENT" ? "unreadable" : "missing", size: 0 };
  }
}

export function registerGrepTool(pi: ExtensionAPI) {
  // ---- everything_grep ------------------------------------------------------

  pi.registerTool({
    name: "everything_grep",
    label: "Everything Grep",
    description:
      "Content search without the directory walk: candidate files selected instantly from the Everything index " + "via `query` (name/path/extension/size/date filters), then scanned by ripgrep (rg >= 16) over that explicit " +
      "list via stdin. Output is byte-compatible with the grep tool (LINE:HASH anchors, same headers, summary, " + "truncation markers, the 500-char cut); grouped rows name the file relative to the CALLER'S cwd " +
      "(absolute when the file sits outside it) and the line-cap footer is always printed (deliberate divergences: " + "pi names rows relative to its own search root and only glues the footer into its limit notice). The answer is " +
      "capped at 20 KB with a budget-aware scan that names unscanned candidates; " + "match lines over 500 chars print '... [truncated]' with the anchor hash on the full line. PREFER over grep " +
      "whenever files can be scoped by name, path, extension, or date; plain grep remains for content-only searches " + "and scope:'symbol'. Windows only.",
    promptSnippet:
      "Content search over an Everything-index file list — instant, no walk, grep-compatible output.",
    promptGuidelines: [
      "Content search with a name/path/type/date clue: use everything_grep (Everything picks the files, ripgrep scans that explicit list, no walk).",
      "Plain grep: only for content-only search (no scoping clue) or scope:'symbol'.",
    ],
    parameters: Type.Object({
      pattern: Type.String({
        description:
          "Pattern to find in file contents. ripgrep's default regex dialect (rg >= 16), applied " + "to ONE line at a time (so ^ and $ are line bounds); pass literal=true to match the text " +
          "exactly. `-i` is set by ignoreCase; inline `(?i)`/`(?s)`/`(?m)` flags are ripgrep syntax. " + "Lookaround and backreferences are NOT part of this dialect (unlike JavaScript RegExp); " +
          "`[[:alpha:]]`, `\\p{L}` and `\\p{Script=Greek}` work, and a bad pattern is refused by rg " + "before any file is searched. PCRE2 is deliberately not enabled. This engine is NOT " +
          "everything_search's regex engine: that tool's `regex:true` hands the pattern to es.exe, " + "whose grammar is PCRE-family. It accepts `[[:alpha:]]`, `\\p{L}`, `(?i:)`, `\\A` and `\\z`; " +
          "it refuses atomic groups `(?>…)`, `\\K`, lookaround and backreferences. " + `A pattern longer than ${MAX_PARAM_BYTES.toLocaleString("en-US")} bytes is refused before any rg spawn: ` +
          "every refusal echoes it back verbatim, and a regular expression that long is a mistake, not a search.",
      }),
      query: Type.Optional(
        Type.String({
          description:
            "Everything index query selecting the candidate files (same syntax as " + "everything_search; at most 2000 candidate files are selected and a larger set is "
            + "refused before any file is read - a query matching MORE ROWS than that is still answered " + "when its surplus rows are folders, because folder rows are never opened and are not charged "
            + "against the cap; a candidate over 2 MiB is skipped, and binary files are never searched). " + "Omit to search the current project directory " + '(ancestor:"<cwd>", excluding node_modules and .git). Those two are ' +
            "Everything PATH SUBSTRING tests, not folder names: any row whose path " + "merely CONTAINS one is skipped, so .gitignore, .gitattributes and " + ".github files are excluded as well (measured in one repo, files and folders " +
            "together: 547 rows outside node_modules fell to 383 once .git was excluded, " + "and of the file rows it dropped the only ones outside a .git folder were the " + "repo's three .gitignore files). An empty " +
            "answer may mean the file you wanted was out of scope - pass your own " + "query to decide the scope. Quote a value " + 'that contains a space: ancestor:"C:\\Program Files", never ' +
            "ancestor:C:\\Program Files - an unquoted value ends at its first " + "space and the words are ANDed, so a spaced path matches nothing. " + 'Examples: ext:ts ancestor:"C:\\proj" !path:node_modules; ' + "size:>10mb dm:today. " +
            `A query longer than ${MAX_PARAM_BYTES.toLocaleString("en-US")} bytes is refused before anything runs: es.exe is ` + "started with this text on its command line to pick the candidates.",
        }),
      ),
      ignoreCase: Type.Optional(
        Type.Boolean({ description: "Ignore case (default: case-sensitive)." }),
      ),
      literal: Type.Optional(
        Type.Boolean({
          description: "Treat pattern as a literal string, not a regular expression.",
        }),
      ),
      context: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            "Lines of context before and after each match (overlapping ranges " + "merge; a line that is both match and context renders as a match). No ceiling: " +
            "a large value prints whole files around every match, and it is the 20 KB answer " + "budget that stops the scan (and names what went unread), not a clamp here.",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: GREP_MAX_LIMIT,
          description: `Max matches to return (default ${GREP_DEFAULT_LIMIT}, max ${GREP_MAX_LIMIT}). Both modes stop at this many MATCHES in total. Coverage has a SECOND ceiling - the answer's byte budget - because a printed row costs bytes where a per-file count does not; summary mode covers MORE files at the same match limit. To cover more files: raise this number, narrow the query or pattern, or use summary mode - whichever ceiling stopped the scan is named in the answer.`,
        }),
      ),
      summary: Type.Optional(
        Type.Boolean({
          description:
            "Per-file match counts only (one line per file, count descending) — no line content, no anchors. " + "A count answer carries no rows, so a context value is not applied to it — the output names that. " +
            "The match limit still caps the total MATCHES here; because a printed row costs bytes where a per-file " + "count does not, the answer's byte budget lets summary mode cover MORE files than the grouped path at " +
            "the same limit. See the extension README for a measured example.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const pattern = stringParam("pattern", params.pattern, "pattern");
      if (!pattern) throw new Error("pattern must be a non-empty string");
      // Read ONCE, validated. pi passes tool parameters through without checking the schema (round 82),
      // and the raw truthiness below INVERTS intent when a caller writes a string: measured 2026-11-05,
      // pattern `b.t` with literal:"false" answered 0 matches (identical to literal:true) while literal
      // mode off answers 3, because "false" is a non-empty string. Same shape for summary and ignoreCase
      // (pattern ALPHA with ignoreCase:"false" answered 2 matches; ignoreCase:false answers 0).
      const literal = flagParam("literal", params.literal);
      const ignoreCaseOn = flagParam("ignoreCase", params.ignoreCase);
      const summaryMode = flagParam("summary", params.summary);
      // pi passes params through unvalidated (round 82), so everything_search's parameters can arrive
      // here too and do nothing; the suffix note beside the coverage note names them (round 92). Do
      // not write the shared list-runner's name in this region - .e2e-grep.mjs counts its mentions.
      const ignoredParams = SEARCH_ONLY_PARAMS.filter((k) => k in params);
      const foreignGrepNote = foreignParamNote("everything_grep", params, FOREIGN_AT_GREP);
      const ignoredGrepNote = () => {
        if (ignoredParams.length === 0) return "";
        const one = ignoredParams.length === 1;
        return `[everything_grep: ${ignoredParams.join(", ")} ${one ? "is not a parameter" : "are not parameters"} of this ` + `tool and ${one ? "was" : "were"} ignored - everything_search has them. No sort is sent to es.exe, so the ` +
          "scan runs in Everything's own name order and a truncated answer covers the FIRST files of that order.]";
      };
      requireRipgrep();
      if (!literal) validateRipgrepPattern(pattern);
      if (signal?.aborted) throw new Error("Cancelled by the caller: this call was aborted before es.exe was started, so nothing was searched.");

      // Clamped like everything_search: an unbounded limit only enlarges the marker's
      // digit count (the scan stops on the output budget regardless), and the fixed
      // GREP_MARKER_RESERVE is sized for the digits a legal limit can produce. A value that is
      // not a number at all is REFUSED, not clamped: with the old Math.floor the NaN reached
      // `totalMatches >= effectiveLimit`, which is false for every count, so the match ceiling
      // silently switched OFF (measured 2026-11-05), and a NaN `context` made the renderer print
      // the "[3 matches in 3 files]" header and NOT ONE match line - a whole answer, lost.
      const effectiveLimit = intParam("limit", params.limit, GREP_DEFAULT_LIMIT, 1, GREP_MAX_LIMIT);
      const context = intParam("context", params.context, 0, 0, WHOLE_NUMBER_MAX);
      const cwd = ctx?.cwd ?? process.cwd();
      // Optional parameter: omitted or null still means "search the cwd" (the documented default, round 83).
      // Anything that IS there must be a string - `query:5` died as "params.query?.trim is not a function".
      const userQuery =
        params.query === undefined || params.query === null
          ? ""
          : stringParam("query", params.query).trim();
      // The cwd is quoted: a spaced working directory must stay ONE function
      // value, or splitQueryTerms would AND its words and silently change the
      // candidate set (the exact failure this extension exists to avoid).
      const esQuery =
        userQuery || `ancestor:"${cwd}" !path:node_modules !path:.git`;

      const list = await fetchEsList({
        query: esQuery,
        fetchCount: MAX_CANDIDATE_FILES + 1,
        detailsMode: false,
        extraCols: [],
        signal,
      });
      // Round 94 F-94-2: the cap branch below may replace the candidate list (folder rows are not charged
      // against a cap that bounds the scan), so the list every later reader uses is named once here.
      let candidateList = list;
      let capRescue = "";
      // Round 117: the three counts the cap rescue measured, kept for the answer shapes that return
      // BEFORE the cap note is pushed (the zero-candidate and single-binary early returns), which until
      // then had no way to say a rescue happened at all.
      let rescueInfo: { rows: number; folders: number; files: number; countsKnown: boolean } | null = null;

      if (
        (list.total != null && list.total > MAX_CANDIDATE_FILES) ||
        list.lines.length > MAX_CANDIDATE_FILES
      ) {
        // The cap bounds the SCAN, so only FILE rows are charged: folder rows are skippedDir and never opened. Appended probe/re-fetch terms are asked of the RESOLVED query (orphan-pipe rest), not the caller's dangling-pipe text.
        const capBase = (orphanPipeReport(esQuery, -1)?.rest ?? esQuery).trim();
        // An empty capBase means the cascade deleted every term; attributes:d alone counts the whole index's folders and the rescue stays gated on a non-empty base.
        const folderProbeQuery = capBase === "" ? "attributes:d" : `${capBase} attributes:d`;
        const probe = await runEs(
          ["-get-result-count", ...termArgs([], splitQueryTerms(folderProbeQuery))],
          signal,
          COUNT_TIMEOUT_MS,
        );
        if (probe.aborted) throw new Error(esFailureMessage(probe, esQuery, -1));
        const folderRows: number | null =
          probe.code === 0 && !probe.spawnError && !probe.timedOut
            ? parseCountAnswer(probe.stdout.toString("utf-8").trim())
            : null;
        const matchedRows = list.total ?? list.lines.length;
        const fileRows = folderRows == null ? null : matchedRows - folderRows;
        // Hoisted so BOTH cap refusals carry the orphan-pipe hint even when the pipe deleted the caller's scope.
        const orphanSentence = orphanDropSentence(esQuery, false);
        const orphanHint = orphanSentence
          ? ` And: ${orphanSentence} Delete the "|" and retry.`
          : "";
        if (capBase !== "" && fileRows != null && fileRows <= MAX_CANDIDATE_FILES) {
          candidateList = await fetchEsList({
            query: `${capBase} !attributes:d`,
            fetchCount: MAX_CANDIDATE_FILES + 1,
            detailsMode: false,
            extraCols: [],
            signal,
          });
          // The +1 keeps the re-fetch able to REFUSE a list that still exceeds the cap instead of trimming a page silently.
          if (
            (candidateList.total != null && candidateList.total > MAX_CANDIDATE_FILES) ||
            candidateList.lines.length > MAX_CANDIDATE_FILES
          ) {
            const narrowedRows = candidateList.total ?? candidateList.lines.length;
            // F-194-1: when this second fetch's OWN count did not answer, `narrowedRows` is the FETCH CEILING
            // (this call asks for MAX+1 rows), not a file count, and nothing else in the call ever asked a
            // files-only count - so there is no file figure to print. Driven 2026-11-07 with query
            // "da:2026-11-07": this branch printed "still selects 2,001 files ... the file-only count is the
            // one that decides" for a query whose files-only count this same tool refuses to ask
            // (`No count asked for: da:2026-11-07 !attributes:d`, details.countSkippedTerm "da:"). A
            // non-indexed scan also fills incrementally, so that page length tracks the fetch size rather
            // than the index. The unknown state prints a floor and drops the claim it cannot keep.
            const fetchCeiling = (MAX_CANDIDATE_FILES + 1).toLocaleString("en-US");
            throw new Error(
              `Candidate cap: after dropping folder rows the query still selects ` + (candidateList.total != null
                ? `${narrowedRows.toLocaleString("en-US")} files, over the ` + `${MAX_CANDIDATE_FILES}-file cap - the file-only count is the one that decides, since ` +
                  "folder rows are never opened and the raw row count could not settle it - and " + `answering anyway would cut the scan short without saying which files the answer missed. `
                : `more than ${fetchCeiling} FILE rows - this answer's narrowed list fetch stopped at its ` + `${fetchCeiling}-row ceiling and this query's file-only count is not askable, so the true ` +
                  "population is at least that high and no file-only count exists anywhere in this call. ") +
                narrowTheQueryAdvice(capBase) + orphanHint,
            );
          }
          // F-179-1: the file figure is the RE-FETCHED list's own count - the population this scan walks and
          // what details.candidatesTotal reports - not `matchedRows - folderRows`, which is the difference of
          // TWO EARLIER counts of a live index. The row and folder figures still come from those calls
          // (nothing else can produce them); when the difference and the narrowed count disagree, the note
          // says so in the open instead of printing arithmetic that does not add.
          // F-194-2 adds the other half: when the NARROWED count is not askable at all, `narrowedFiles` IS
          // `fileRows` by construction, so the agreeing wording would print a difference under the promise
          // that this is the re-fetched list's own count - the figure the README says `details.candidatesTotal`
          // reports, which on that shape is null. Same trap one branch earlier: when the ROW count did not
          // answer, `matchedRows` is this answer's own page length, so it prints as a floor.
          const narrowedFiles = candidateList.total ?? fileRows;
          const { note, info } = capRescueAccounting(list, candidateList, matchedRows, folderRows!, fileRows, narrowedFiles, capBase);
          capRescue = note;
          rescueInfo = info;
        } else {
          throw new Error(
            // The figure and its label are chosen together by `capRefusalFigure`: the FILE rows when the
            // folder probe answered, honest ROWS when it did not (round 179 F-179-2: labelling a row count
            // "files" over-claimed, because the folders inside it are not charged against this cap). The
            // folders the query also matched are counted in the sentence below instead of inflating this one.
            // F-195-01: `fileRows` is `matchedRows - folderRows` and `matchedRows` falls back to THIS ANSWER'S
            // PAGE LENGTH when the row count did not answer, so beside a whole-population folder count it is a
            // page floor minus a population - not a file count, and it can go negative. Only a real row count
            // makes it a figure this refusal may label "files".
            `Candidate cap: the query matched ${capRefusalFigure(list.total == null ? null : fileRows, list.total)}, over the ` + `${MAX_CANDIDATE_FILES}-file cap. ` +
              // The quoting advice used to be appended here unconditionally, and it sent agents fixing
              // something that was already right: measured 2026-11-04 on
              // ancestor:"C:/Users/<you>/AppData/Roaming/npm" ext:js (18,483 files, quoted correctly).
              // An UNQUOTED spaced function value scopes to one word, which makes a result set SMALLER, so
              // it can never be the reason a query matched too many files. prepareEsQuery warns about it
              // on the old es.exe where it is a false zero; that is its home, not a cap refusal.
              (folderRows == null || folderRows === 0
                ? ""
                // F-194-3: a 2,001-row population can hold exactly ONE folder, and this clause read
                // "1 of the matched rows are folders" (driven 2026-11-07, C:\tmp\esq194-fix\onefolder).
                : (list.total == null
                    // F-195-04: with no row count the subtraction below is a page length minus a whole-index
                    // folder count (measured on a `da:`-scoped scope: a 2,001-row fetch floor beside a folder
                    // probe of 99,854), which prints a NEGATIVE "files are". The probe's own count is the only
                    // honest figure here, and no file figure is claimed.
                    ? `${folderRows.toLocaleString("en-US")} of this query's rows ` + (folderRows === 1 ? "is a folder," : "are folders,") + " which grep never opens and does not count against the cap; the row figure above is a " +
                      "fetch floor, this query's file-only count did not answer, so no file figure is claimed. "
                    : `${folderRows.toLocaleString("en-US")} of the matched rows ` +
                      // Only the count noun inflects. The relative clause's subject is GREP ("grep never opens
                      // them and does not count them against the cap"), so `does` never becomes `do` - the first
                      // draft of this fix inflected it and case 78's pin refused it.
                      (folderRows === 1 ? "is a folder," : "are folders,") + ` which grep never opens and does not count against the cap; ` + `${fileRows!.toLocaleString("en-US")} files are. `)) +
              // F-194-7: round 119's rule is that every question about this population is asked of the text
              // es.exe ran, so the narrowing census reads `capBase` - a dangling `|` may have deleted one of
              // the four from the string the caller typed, and the caller must not be told it is applied.
              narrowTheQueryAdvice(capBase) + orphanHint,
          );
        }
      }
      const candidates = candidateList.lines.slice(0, MAX_CANDIDATE_FILES);
      const detailsFor = (extra: Partial<GrepDetails> = {}): GrepDetails =>
        grepDetails({ pattern, query: userQuery === "" ? null : userQuery,
          esQuery: candidateList.esQuery, candidatesTotal: candidateList.total, ...extra });

      if (candidates.length === 0) {
        const orphanZero = orphanDropSentence(esQuery);
        // pi parity stays the FIRST line; the note (one helper shared with everything_search,
        // round 17) says these files were never candidates, so "0 matches" is not an answer
        // about their contents.
        const zeroText = `[0 matches in 0 files]` +
                // Round 152 F-13: the escape-operator guard lives in the shared list pipeline, so a
                // grep `query` holding `\ext:ts` gets this same false zero - the warning rides along
                // after the parity line, which must stay first.
                (candidateList.escapeWarning ? "\n" + candidateList.escapeWarning.trimEnd() : "") +
                // Round 117 F-117-2: when the cap rescue re-selected the candidate list as FILES only and
                // that list came back empty, every row the query matched was a FOLDER row. "the Everything
                // query selected 0 candidate files" was then false (measured 2026-11-05: `attributes:d size:>1mb`
                // = 36,931 rows, 0 of them files; 36,434 the same way on 2026-11-07 - the answer claimed zero candidates and no cap note, while
                // the same folders at 100 rows got the all-directory note from the main return path).
                "\n[everything_grep: " +
                // F-195-04: this gate is chosen from what the FETCH showed as well as from the derived count.
                // `rescueInfo.files` is `candidateList.total ?? fileRows`, and `fileRows` can be negative in the
                // no-row-count state, which used to miss this gate and print the generic zero for a scope whose
                // every row is a folder. F-195-02: when no count answered for this shape's population either, a
                // zero is a property of the FETCH, not of the query, and the note says only that.
                (rescueInfo !== null && (candidateList.lines.length === 0 || rescueInfo.files === 0)
                  ? (rescueInfo.countsKnown
                      ? `the query selected ${rescueInfo.rows.toLocaleString("en-US")} rows and every one of ` + `them is a folder row, which this tool never opens (the candidate list was re-selected ` +
                        `as files only after the row count passed the ${MAX_CANDIDATE_FILES}-file cap), so no ` + "file was openable - "
                      // F-194-2: with either count unaskable that arithmetic is not a count of the
                      // population, so this shape claims only what it actually fetched: an empty files-only list.
                      // F-195-04: the folder probe is one count this call DID get - the rescue gate cannot be
                      // reached without it - so the note names the folders it found instead of leaving only a
                      // fetch failure, and still claims no row total.
                      : "the candidate list this tool re-selected as FILES only came back empty, " + `the folder probe for this query counts ${rescueInfo.folders.toLocaleString("en-US")} ` +
                        `folder row${rescueInfo.folders === 1 ? "" : "s"}, and the counts for this query are ` + "not askable, so this answer cannot say how many rows the query held - ")
                  : candidateList.total == null
                    // Round 199 F-199-02: `everything_search`'s zero page names the term whose count was never
                    // asked (round 198); this answer named neither term nor reason for the SAME state on the
                    // SAME query - `orientation:>1 ext:mjs` printed the term on one tool and nothing here
                    // (C:/tmp/esq199/out199b.txt). `fetchEsList` already hands every caller the skip, so name
                    // it. A null `candidatesTotal` has two routes, so this splits the way `buildResultText`'s
                    // header splits: a count this call refused to ask, and a count that was asked and did not
                    // answer. Round 199 never met the second one; round 200 did, with a pattern no file holds over
                    // `orientation:>1 ext:json`: `candidatesTotal: null` and this sentence at 15,162 and 15,164 ms
                    // of three runs (84,237 entries fitted the 88,235 that `orientation:`'s THEN-170 us lease bought,
                    // and the count then overran the 15 s leash; the third run's count answered at 12,025 ms and took
                    // the counted-zero arm). Round 203's 600 us `orientation:` rate closes THAT route - a partner that
                    // size is skipped before it is asked. Which side a run lands on is cache warmth, so the suite welds the
                    // invariant rather than a fixed shape. It stays the shorter sentence.
                    ? "the candidate list this fetch returned came back empty and " + (candidateList.countSkippedTerm
                        ? `no count was asked for this query: \`${candidateList.countSkippedTerm.term}\` is a ` + "value this index answers only by testing every entry, and this call did not count " + "it, "
                        : "no count answered for this query, ") + "so this answer cannot say how many candidate files the query selected - "
                    : "the Everything query selected 0 candidate files, so no file was opened - ") + "this answer says nothing about any file's contents. " + (userQuery
                  ? "Run everything_search with the same query to see what it selects; " + "everything_syntax lists the scope terms (ext:, path:, ancestor:, parent:).]"
                  : // Round 52 F-52-1: with no `query` (or a blank one) the scope was the working-directory
                    // default, so "the same query" named something the caller never typed and could not
                    // retype. Measured through execute() with a ctx naming an empty folder: this branch IS
                    // reachable without a query, and esQuery holds the scope that actually ran.
                    // F-117-3: verbatim, like `defaultScopeNote` - the answer must show the query that ran,
                    // not a JSON-escaped spelling of it (a pasted `\"` form answers 0).
                    "No query was given, so the scope was this working directory: " + `${boundedEcho(esQuery)}. Those two exclusions are Everything PATH SUBSTRING ` +
                    "tests, not folder names, so a row whose path merely CONTAINS either string is out of " + "the set - a .gitignore file anywhere is excluded, which is how a directory holding " +
                    "rows can still select zero candidates. Pass query: to widen it; everything_syntax " + "lists the scope terms (ext:, path:, ancestor:, parent:).]") +
                (orphanZero === "" ? "" : capAnswerNote(`\n[everything_grep: ${orphanZero}]`)) + capAnswerNote(backslashRootNote(esQuery)) + (queryAsksRegex(esQuery)
                  ? ""
                  : // Round 52 F-52-3: `(` `)` in a regex query are regex groups, so this hint is a claim
                    // about which grammar ran. everything_grep has NO `regex` parameter (measured: a call
                    // passing regex:true ignored it and esQuery came back "(zzznope52)"), so the reachable
                    // spelling here is the in-query `regex:` function - and neither this branch nor
                    // noResultsText tested it, so `regex:(plain)` was told Everything has no grouping
                    // operator. Round 50 tested the flag spelling only.
                    capAnswerNote(parenZeroNote(esQuery, "everything_grep"))) + (foreignGrepNote ? capAnswerNote(foreignGrepNote) : "") + (ignoredGrepNote() ? "\n" + capAnswerNote(ignoredGrepNote()) : "");
        // The SAME key set every other answer this tool gives carries, so a caller that
        // reads details.candidatesTotal blind never gets undefined. Every counter here is 0 because nothing
        // was FETCHED, and the skip-accounting sum (scanned + notScanned + the four skip buckets + dir =
        // total) closes wherever a count answered. Round 199 F-199-01 struck the same "zero is the honest
        // value" shortcut from `candidatesTotal` alone: hardcoding 0 there let the printed note say "this
        // answer cannot say how many candidate files the query selected" while the machine-readable field
        // asserted that zero - the false zero this project hunts, on the channel a model does not see. The
        // field is the count call's reply, so it is null exactly when that call was never asked or did not
        // answer, which is the fact the note beside it names and the README's identity discounts.
        return textAnswer(zeroText, detailsFor());
      }

      // In-process scan + budget-aware render (synchronous): files are read in
      // candidate order and each matching file is rendered as soon as it is
      // scanned, so the scan stops the moment the output budget or the match
      // limit is full — later files stay unscanned (no wasted I/O, no post-hoc
      // cut). Rendered lines are always whole (head-first, like truncateHead).
      interface GrepCandidate {
        abs: string;
        lines: string[] | null;
        matches: number[]; // 1-based line numbers
        status: "unscanned" | "ok" | "binary" | "missing" | "unreadable" | "big" | "dir";
        transcoded: boolean; // text came from a UTF-16 transcode - see the render site
      }
      const files: GrepCandidate[] = candidates.map((abs) => ({
        abs,
        lines: null,
        matches: [],
        status: "unscanned" as const,
        transcoded: false,
      }));
      let skippedBinary = 0;
      let skippedMissing = 0;
      let skippedBig = 0;
      let totalMatches = 0;
      let stop = false;
      let budgetStopped = false;
      let perFileCapApplied = false;
      let anyLineTruncated = false;

      // summaryMode, literal and ignoreCaseOn were read and validated at the top of this execute().
      const groupBlocks: string[][] = []; // rendered lines per matching file
      let renderedBytes = 0;
      // Lines of the LAST group the byte budget could not fit (includes a "... +N more
      // matches" note if that was the line cut) - the budget marker names this explicitly.
      let budgetCutLines = 0;
      // Whole groups dropped because only their header line fit (see renderFile): a file with matches
      // that is inside `files` but printed nowhere, so it has to be counted or the answer cannot close.
      let budgetDroppedGroups = 0;
      // The header ("[N matches in M files]") is emitted after the scan, so
      // reserve room for it up front; GREP_MARKER_RESERVE covers the worst
      // case of the suffix markers (limit + line-cap footer + budget stop).
      const HEADER_RESERVE = 40;
      const budget = GREP_OUTPUT_MAX_BYTES - GREP_MARKER_RESERVE - HEADER_RESERVE;
      const byteLen = (s: string) => Buffer.byteLength(s, "utf8");

      // Render one scanned file's group (head-first, whole lines only).
      // Returns true when the output budget was hit — the scan must stop.
      const renderFile = (f: GrepCandidate, applyCap: boolean): boolean => {
        if (summaryMode) return false;
        const group: GrepRenderGroup = {
          displayPath: displayPathFor(f.abs, cwd),
          absolutePath: f.abs,
          matchCount: f.matches.length,
          lines: f.lines,
          transcoded: f.transcoded,
          matches: f.matches,
        };
        const { lines: entries, truncated: entryFlags } = renderGrepGroupEntries(
          group,
          context,
          applyCap,
        );
        const groupLines = [
          `--- ${group.displayPath} (${group.matchCount} matches) ---`,
          ...entries,
        ];
        const lineFlags = [false, ...entryFlags]; // parallel to groupLines
        const fit = fitGrepGroupLines(groupLines, lineFlags, budget - renderedBytes);
        if (fit.truncated) anyLineTruncated = true;
      // A byte cut can stop a block immediately AFTER a `--` separator, which prints a separator with
      // nothing after it. pi renders `--` only BETWEEN two runs of lines and never emits a trailing one, and
      // a dangling one is worse than cosmetic: it reads as "content elided here". Measured 2026-11-04 on the
      // notecorpus fixture at context 0: the last printed group held rows 1,4,7,10,13 plus FIVE separators,
      // the fifth dangling above the blank line that precedes the budget marker. Trailing separators go back
      // to the cut count, so rendered + cut still accounts for every line the group held (that group holds
      // 22 lines: header + 10 rows + 10 separators + the one `... +K more matches` note the cut swallows).
      // A group that kept only its HEADER line would print
      // "--- file (22 matches) ---" with no rows beneath it - pi never renders such a
      // group (its per-file cap always leaves a "... +N more matches" note), so drop it
      // and do not charge its bytes; the next file gets the room instead. fileCount
      // stays a PRE-cap files-with-matches count; README's grep contract says so.
      // Measured 2026-11-04 (limit:300 over the 405-file answertrim fixture) such a group WAS dropped
      // and named nowhere: the answer led with "[112 matches in 112 files]" while printed groups (109)
      // plus details.answerCapTrimmedFiles (2) came to 111, and the only clue was "1 rendered line cut
      // from the last file" - a file that IS printed. So a dropped group is counted, and its lines are
      // NOT charged to budgetCutLines, which means "cut from a group you can see".
      if (fit.kept.length > 1) {
        groupBlocks.push(fit.kept);
        renderedBytes += fit.bytes;
        budgetCutLines = fit.cutLines;
      } else if (fit.hitBudget) {
        budgetDroppedGroups++;
      }
        return fit.hitBudget;
      };

      // runningMatches = matches found in files BEFORE the current one. The
      // per-file cap (10/file) applies to a file when the total INCLUDING its own
      // matches exceeds 50. DELIBERATE deviation from pi's truncateGrepIR, which gates
      // GLOBALLY on the finished total and then caps every file: it truncates a result it
      // already holds, while we stream and stop on budget, so the decision must be made
      // per file at render time. README design decision 6; a round-6 review filed this as
      // a defect and the decision was reaffirmed (2026-11-04) - do not "fix" it back.
      let runningMatches = 0;
      const applyScan = (idx: number, scan: RgFileScan): boolean => {
        const f = files[idx];
        if (scan.status === "missing") {
          f.status = "missing";
          skippedMissing++;
          return stop;
        }
        if (scan.status === "unreadable") { f.status = "unreadable"; return stop; }
        if (scan.status === "binary") { f.status = "binary"; skippedBinary++; return stop; }
        f.status = "ok";
        f.transcoded = scan.transcoded;
        f.matches = scan.matches;
        f.lines = summaryMode ? [] : scan.lines;
        totalMatches += f.matches.length;
        if (totalMatches >= effectiveLimit) stop = true;
        if (f.matches.length > 0) {
          const applyCap = runningMatches + f.matches.length > GREP_TRUNCATION_THRESHOLD;
          if (applyCap && !summaryMode) perFileCapApplied = true;
          if (renderFile(f, applyCap)) { stop = true; budgetStopped = true; }
          runningMatches += f.matches.length;
        }
        f.lines = [];
        return stop;
      };
      const applyPre = (idx: number, status: RgPreStatus): void => {
        const f = files[idx];
        if (status === "dir") f.status = "dir";
        else if (status === "big") { f.status = "big"; skippedBig++; }
        else if (status === "unreadable") f.status = "unreadable";
        else if (status === "missing") { f.status = "missing"; skippedMissing++; }
      };

      // One candidate keeps the per-file path; several share ONE long-lived rg process.
      let pre: CandidateClass[] | null = null;
      let eligibleIdx: number[] = [];
      if (candidates.length > 1) {
        pre = files.map((f) => classifyCandidate(f));
        eligibleIdx = pre.map((c, i) => (c.status ? -1 : i)).filter((i) => i >= 0);
      }
      if (pre === null || eligibleIdx.length <= 1) {
        for (let i = 0; i < files.length && !stop; i++) {
          const f = files[i];
          const cls = classifyCandidate(f);
          if (cls.status === "dir") { f.status = "dir"; continue; }
          if (cls.status === "big") { f.status = "big"; skippedBig++; continue; }
          if (cls.status === "unreadable") { f.status = "unreadable"; continue; }
          if (cls.status === "missing") {
            f.status = "missing";
            skippedMissing++;
            continue;
          }
          const fileSize = cls.size;
          const scan = await runRipgrepFile(f.abs, {
            pattern,
            literal,
            ignoreCase: ignoreCaseOn,
            context,
            maxCount: effectiveLimit - totalMatches,
            fileSize,
            summaryMode,
            signal,
          });
          applyScan(i, scan);
        }
      } else {
        const preList = pre;
        const items = eligibleIdx.map((index) => ({ index, abs: files[index].abs, size: preList[index].size }));
        const remainingMatches = (): number => Math.max(0, effectiveLimit - totalMatches);
        await runRipgrepBatch(preList, items, {
          pattern,
          literal,
          ignoreCase: ignoreCaseOn,
          context,
          maxCount: effectiveLimit,
          summaryMode,
          signal,
        }, {
          onPre: applyPre,
          onScan: applyScan,
          fallback: (_index, item) => runRipgrepFile(item.abs, {
            pattern,
            literal,
            ignoreCase: ignoreCaseOn,
            context,
            maxCount: remainingMatches(),
            fileSize: item.size,
            summaryMode,
            signal,
          }),
          remainingMatches,
        });
      }

      // Single binary candidate → explain the silence (grep skips binaries).
      if (candidates.length === 1 && files[0].status === "binary") {
        const binaryText = `[Warning: '${candidates[0]}' appears to be a binary file — grep skips binary files. Use a hex tool or the read tool to inspect it.]` +
          (candidateList.escapeWarning ? "\n" + candidateList.escapeWarning.trimEnd() : "") + // round 152 F-13
          // Round 116 F-116-1: this early return used to carry NO scope disclosure of any kind, so an
          // omitted `query` here left the caller unable to see that the ONE candidate was a set the tool
          // had narrowed for them (measured: a cwd holding one binary file answered the warning only).
          (userQuery === ""
            ? "\n\n" + defaultScopeNote(candidateList.esQuery, rescueInfo !== null)
            : "") +
          // Round 154 F-1: `defaultScopeNote`'s rescued clause points at "the cap note in
          // this answer" - the main return pushes it (capAnswerNote(capRescue)); this early
          // return must carry it too, or the pointer names a note that never prints.
          (capRescue !== ""
            ? "\n" + capAnswerNote(`[everything_grep: ${capRescue}]`)
            : "") + (foreignGrepNote ? capAnswerNote(foreignGrepNote) : "") + (ignoredGrepNote() ? "\n" + capAnswerNote(ignoredGrepNote()) : "");
        // The same 19-key contract as every other answer this tool gives (see the
        // zero-candidate shape above). Round 199 F-199-01: `candidatesTotal` is the candidate COUNT call's
        // reply wherever it runs, so this carries that reply rather than the one row the answer names - on a
        // scope whose count was never asked (a priced walk) the honest field is null, and the identity the
        // extension README documents for these buckets is evaluable only when that field is not null.
        return textAnswer(binaryText, detailsFor({ skippedBinary: 1 }));
      }

      const matchedFiles = files.filter((f) => f.matches.length > 0);
      const fileCount = matchedFiles.length;
      // Unscanned rows have no status classification yet, so a folder row left behind a limit or
      // byte-budget stop would otherwise be counted as a candidate FILE. Probe unscanned rows cheaply
      // with the same stat/lstat rule the scan uses, and keep exact file/folder denominators everywhere
      // a count is printed. Details.skippedDir still counts only folder rows the scan reached.
      const probeCandidateDir = (abs: string): boolean => {
        try {
          if (statSync(abs).isDirectory()) return true;
        } catch {
          try {
            const lst = lstatSync(abs);
            if (lst.isSymbolicLink() || lst.isDirectory()) return true;
          } catch { /* refused or gone: its type is unknown, not proved to be a folder */ }
        }
        return false;
      };
      const unscannedDirRows = files.filter((f) => f.status === "unscanned" && probeCandidateDir(f.abs)).length;
      const allDirRows = files.filter((f) => f.status === "dir").length + unscannedDirRows;
      const fileCandidates = files.length - allDirRows;
      let text: string;
      // Everything that will be printed except the notes: header line first, then either one line per
      // matching file (summary) or the rendered groups. Trimmed after the notes are built, never before.
      let rowLines: string[] = [];
      // pi appends the limit marker after BOTH output shapes (grep-output.ts:158-160), so a
      // summary cut short by `limit` has to warn too. Without it a partial count reads as
      // final - observed: "[3 matches in 1 files] … \huge.ts: 9 matches" with no warning
      // while the true count was 1,200, and only the grouped path told the truth.
      const suffixes: string[] = [];
      if (totalMatches >= effectiveLimit) {
        suffixes.push(
          `[Search stopped at ${effectiveLimit} matches; completeness unknown — refine pattern or increase limit]`,
        );
      }
      if (summaryMode) {
        // Summary = count-only. It stops at `limit` exactly like the grouped path (the scan is NOT
        // guaranteed to complete - the old comment here claimed it was). Its file list is NOT trimmed here
        // any more: giving it a row-only budget (20,480 - 320) is what let the finished answer overflow,
        // and the note reporting the trim then died in the final clamp (round 31 F-1). Every entry is
        // rendered and the single answer-cap trim at the end of execute() decides what fits, with the
        // notes' bytes already known.
        rowLines = [
          `[${totalMatches} matches in ${fileCount} files]`,
          ...[...matchedFiles]
            .sort((a, b) => b.matches.length - a.matches.length)
            .map((f) => `${f.abs}: ${f.matches.length} matches`),
        ];
        if (context > 0) {
          // Same rule as everything_search's count_only answer (round 21): a parameter this output
          // shape cannot honour is named, not swallowed. Measured 2026-11-04: summary + context:3
          // returned byte-identical output to summary alone, with nothing to tell them apart.
          suffixes.push(
            `[everything_grep: summary mode prints per-file counts only — context:${context} is not applied to this answer]`,
          );
        }
      } else {
        rowLines = [`[${totalMatches} matches in ${fileCount} files]`, ...groupBlocks.flat()];
        if (anyLineTruncated) suffixes.push(LINE_TRUNC_FOOTER);
        if (budgetStopped) {
          const notScanned = files.filter((f) => f.status === "unscanned").length;
          // Round 156 F-7: a folder row sitting behind the cut was never stat'd, so it hides in
          // `unscanned` - the marker must not call it a candidate FILE (the never-read note of
          // round 95 F-95-1 already gives folder rows their own clause; this is the same fact).
          const dirRowsG = allDirRows;
          suffixes.push(
            `[everything_grep: output budget (${formatSize(GREP_OUTPUT_MAX_BYTES)}) reached after ` +
              // Round 169 F-1/F-5: the noun agrees with what is being counted, and the denominator
              // travels with it. Without `of ${files.length}` this is the only coverage count in a
              // budget-stopped answer and nothing in that answer states what it is a part of (the
              // independent count_only of the driven query answered 171 while the marker said 167, and
              // 4 read). The folder arm's first cut also printed the noun twice - driven live through
              // execute(): "5 candidate candidate not scanned".
              `${totalMatches} matches in ${fileCount} files. ${notScanned} of ${files.length} ` + `${dirRowsG ? `candidate${files.length === 1 ? "" : "s"}` : `candidate file${files.length === 1 ? "" : "s"}`} not ` + `scanned` + (dirRowsG
                ? ` (the candidate list also held ${dirRowsG} folder row${dirRowsG === 1 ? "" : "s"}; ` + "some of the unscanned candidates may be folder rows, which this tool never opens)"
                : "") +
              // A byte cut INSIDE a file also swallows that file's "... +N more matches"
              // note (it is the group's last line), so the loss must be named here or
              // nothing reports it at all.
              (budgetCutLines > 0
                ? `, and ${budgetCutLines} rendered line${budgetCutLines === 1 ? "" : "s"} cut from the ` + `last printed file`
                : "") + (budgetDroppedGroups > 0
                ? `, and ${budgetDroppedGroups} file${budgetDroppedGroups === 1 ? "" : "s"} with matches ` + `not printed at all (group did not fit the remaining room)`
                : "") + `. Narrow the pattern or query, or use summary mode.]`,
          );
        }
      }
      // Skip accounting has no pi analogue to copy: pi's grep ABORTS the whole search when one
      // file is unreadable (measured 2026-11-04, a corpus with one exclusively-locked file - it
      // printed only "rg: ... used by another process (os error 32)" and returned ZERO matches for
      // the entire root), while we keep scanning. Our counts are therefore a completeness claim
      // only we can qualify: without this note, a search that skipped a 3.4 MB file and a locked
      // one printed "[1 matches in 1 files]" and read as exhaustive. Names are capped at 5 per
      // reason; binaries are counted but never named (a folder of PNGs would drown the note).
      const notSearched: { n: number; label: string; names: string[] }[] = [];
      const big = files.filter((f) => f.status === "big");
      const gone = files.filter((f) => f.status === "missing");
      const unreadable = files.filter((f) => f.status === "unreadable");
      const binaries = files.filter((f) => f.status === "binary");
      if (big.length) notSearched.push({ n: big.length, label: `over the ${formatSize(MAX_GREP_FILE_BYTES)} size limit`, names: big.map((f) => f.abs) });
      if (gone.length) notSearched.push({ n: gone.length, label: "indexed but no longer on disk", names: gone.map((f) => f.abs) });
      if (unreadable.length) notSearched.push({ n: unreadable.length, label: "could not be read (locked or access denied)", names: unreadable.map((f) => f.abs) });
      if (binaries.length) notSearched.push({ n: binaries.length, label: "binary", names: [] });
      const dirRows = allDirRows;
      // Round 226: the skip note's denominator is FILE candidates (folder rows excluded), and it is
      // printed IN the note because a COMPLETED zero-match scan carries no coverage note - that note
      // fires only when the scan stopped early (neverRead > 0) - so this marker was the only number
      // in the answer, and "20 candidate files NOT searched" read as "the candidate set was 20 files"
      // (measured 2026-12-10 through the deployed tool: 20 skipped of 1,668 file candidates under the
      // gentle-pi package, misread as the whole candidate set).
      if (notSearched.length) {
        const totalSkipped = notSearched.reduce((a, s) => a + s.n, 0);
        const parts = notSearched.map((s) => {
          const named = s.names.length
            ? ` (${s.names.slice(0, 5).map((p) => basename(p)).join(", ")}${s.names.length > 5 ? ` +${s.names.length - 5} more` : ""})`
            : "";
          return `${s.n} ${s.label}${named}`;
        });
        suffixes.push(
          `[everything_grep: ${totalSkipped} of ${fileCandidates} candidate file${fileCandidates === 1 ? "" : "s"} NOT searched - ${parts.join("; ")}. ` + `The counts above exclude them; search those files directly if they matter.]`,
        );
      }
      // The never-read note reports candidates actually searched (status ok), not files.length - neverRead; the denominator is FILE candidates only, with folders named separately. With no folders in the list the note stays byte-identical to the old wording.
      const neverRead = files.filter((f) => f.status === "unscanned").length - unscannedDirRows;
      const searchedCount = files.filter((f) => f.status === "ok").length;
      if (neverRead > 0 && !budgetStopped) {
        suffixes.push(
          `[everything_grep: the counts above cover ${searchedCount} of ` + `${fileCandidates} candidate file${fileCandidates === 1 ? "" : "s"}` + (dirRows
              ? ` (the candidate list also held ${dirRows} folder row${dirRows === 1 ? "" : "s"}, ` + "which this tool never opens)"
              : "") + `; ${neverRead} were never read. ` + "The scan order is Everything's own name order, not path order, so the files " + "never read are the TAIL of that order.]",
        );
      }
      // Ignored search-only parameters are named (sort matters: no sort is sent, so Everything's name order decides coverage). A cap-rescued list names the rows it dropped; an invented default scope names the query and the path-substring exclusions.
      if (userQuery === "") {
        // On a rescued call this is the re-fetched candidate list's own esQuery.
        suffixes.push(defaultScopeNote(candidateList.esQuery, rescueInfo !== null));
      }

      if (capRescue !== "") suffixes.push(capAnswerNote(`[everything_grep: ${capRescue}]`));
      if (foreignGrepNote !== "") suffixes.push(foreignGrepNote);
      const ignoredGrep = ignoredGrepNote();
      if (ignoredGrep !== "") suffixes.push(ignoredGrep);
      // A zero aimed at directories gets a hint naming a working ancestor: query; folders are omitted from the skip note on purpose.
      const dirs = files.filter((f) => f.status === "dir");
      // Only when EVERY candidate was a directory: ancestor: queries also match folders alongside real files.
      if (totalMatches === 0 && dirs.length > 0 && dirs.length === files.length) {
        const listed = dirs.slice(0, 3);
        const listOfNames = listed.map((d) => `"${basename(d.abs)}"`).join(", ");
        const more = dirs.length > listed.length ? ` +${dirs.length - listed.length} more` : "";
        // Use the folder's OWN path in the example: ancestor: takes a path, not a basename.
        suffixes.push(
          `[everything_grep: 0 matches, and the only ${dirs.length === 1 ? "candidate was a directory" : "candidates were directories"} (${listOfNames}${more}) - directories are not searchable. To search a folder's contents, match the files inside it instead, e.g. ancestor:"${listed[0].abs}"].`,
        );
      }
      // An orphan pipe changes which candidate files are opened; reuse everything_search's note with grep's tail, skipped for in-query regex where a pipe may be pattern text.
      if (!queryAsksRegex(esQuery)) {
        const scopeNote = orScopeNote(esQuery, -1);
        const PRE = "\n[everything_search: ";
        if (scopeNote.startsWith(PRE) && scopeNote.endsWith("]")) {
          // Normalise the sentence seam: some borrowed note variants end without a full stop.
          const body = scopeNote.slice(PRE.length, -1).replace(/[.\s]+$/, "");
          // Bound the QUOTED query, not the finished note, so the clarification tail survives; the budget stays well under MAX_NOTE_BYTES.
          const QUOTE_BUDGET_BYTES = MAX_ECHO_BYTES;
          const quoted =
            byteLen(body) <= QUOTE_BUDGET_BYTES
              ? body
              : `${headBytes(body, QUOTE_BUDGET_BYTES)} (this note quotes a ${byteLen(body).toLocaleString("en-US")}-byte query; the rest is not repeated)`;
          suffixes.push(
            `[everything_grep: ${quoted}. For this tool those claims are about the CANDIDATE FILES the query ` + `selected and opened, not only about matches.]`,
          );
        }
      }
      // Notes ride outside the row budget, so cut WHOLE trailing groups here (never notes) and disclose what went unprinted; 'a further' only when the scan-side budget marker is in this answer.
      const dropNote = (lines: number, files: number) =>
        `[everything_grep: answer cap (${formatSize(GREP_OUTPUT_MAX_BYTES)}) reached — ` + `${budgetStopped ? "a further " : ""}${lines} rendered line${lines === 1 ? "" : "s"} from ${files} ` +
        `file${files === 1 ? "" : "s"} not printed; the counts above are what was FOUND. Narrow the ` + `pattern or query.]`;
      const joinBytes = (arr: string[]) => arr.reduce((a, s) => a + byteLen(s) + 1, 0);
      let trimmedLines = 0;
      let trimmedFiles = 0;
      // joinBytes over-counts each array by one separator, so this is never optimistic.
      const answerFits = () =>
        joinBytes(rowLines) + joinBytes(suffixes) + (trimmedFiles ? byteLen(dropNote(trimmedLines, trimmedFiles)) + 2 : 0) <=
          // Round 156 F-1: the escape/aged-build warning is prepended after this loop, so its
          // bytes must be reserved HERE - otherwise a warning-only overflow trips the final
          // "internal accounting bug" guard and the trim below undercounts by the warning's size.
          (candidateList.escapeWarning ? byteLen(candidateList.escapeWarning) + 1 : 0) + GREP_OUTPUT_MAX_BYTES;
      while (!answerFits() && (summaryMode ? rowLines.length > 1 : groupBlocks.length > 0)) {
        if (summaryMode) {
          rowLines.pop();
          trimmedLines++;
          trimmedFiles++;
        } else {
          trimmedLines += groupBlocks.pop()!.length;
          trimmedFiles++;
          rowLines = [rowLines[0], ...groupBlocks.flat()];
        }
      }
      if (trimmedFiles > 0) suffixes.push(dropNote(trimmedLines, trimmedFiles));

      text = rowLines.join("\n");
      // Round 152 F-13: the escape-operator guard runs in the SHARED list pipeline - a grep `query`
      // holding `\ext:ts` gets the same false zero as a search query, so its warning rides along.
      // After the header line: pi parity keeps the FIRST line (the suite pins it).
      if (candidateList.escapeWarning) text = rowLines[0] + "\n" + candidateList.escapeWarning.trimEnd() + text.slice(rowLines[0].length);
      if (suffixes.length > 0) text += "\n\n" + suffixes.join("\n");

      // Final guard: the header + marker reserves above make text ≤ cap by
      // construction, so this must never fire in practice. If it does, a
      // reserve was miscalculated — cut head-first and say so plainly
      // (instead of silently overflowing the response cap).
      if (Buffer.byteLength(text, "utf8") > GREP_OUTPUT_MAX_BYTES) {
        const clamped = truncateHead(text, {
          maxLines: DEFAULT_MAX_LINES,
          maxBytes: GREP_OUTPUT_MAX_BYTES - 200,
        });
        text = `${clamped.content}\n\n[everything_grep: output exceeded ${formatSize(GREP_OUTPUT_MAX_BYTES)} after rendering — internal accounting bug; narrow the pattern or query.]`;
        // budgetStopped is deliberately NOT set here: this arm is not the scan-side budget stop, the
        // answer-cap note above was already rendered, and setting it would only make
        // details.budgetStopped claim a marker this answer never printed.
      }

      // What the answer-cap trim removed, so a trimmed answer is diagnosable without re-running it.
      // Bytes-of-output accounting, so a truncated answer reconciles without re-running it:
      // lines cut inside a group that IS printed, and whole groups dropped for lack of room.
      return textAnswer(text, detailsFor({
        candidatesScanned: files.filter((f) => f.status === "ok").length,
        candidatesNotScanned: files.filter((f) => f.status === "unscanned").length,
        matches: totalMatches,
        files: fileCount,
        skippedBinary,
        skippedMissing,
        skippedUnreadable: files.filter((f) => f.status === "unreadable").length,
        skippedDir: files.filter((f) => f.status === "dir").length,
        skippedBig,
        perFileCapApplied,
        budgetStopped,
        answerCapTrimmedFiles: trimmedFiles,
        answerCapTrimmedLines: trimmedLines,
        budgetCutLines,
        budgetDroppedGroups,
      }));
    },
  });
}
