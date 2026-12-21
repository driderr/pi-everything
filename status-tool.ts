import { spawnSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  STALE_AFTER_MS, STATUS_COUNT_TIMEOUT_MS, STATUS_FRESH_TIMEOUT_MS,
  STATUS_VERSION_TIMEOUT_MS, WHERE_TIMEOUT_MS, agoText, secs, textAnswer,
} from "./shared";
import { flagParam } from "./params";
import { argvGateState, runEs } from "./es-list";

// ---------------------------------------------------------------------------
// Health check
// ---------------------------------------------------------------------------

interface Health {
  ok: boolean;
  esVersion?: string;
  /** why there is no version string when es.exe itself did start (timeout / non-zero exit) */
  esProbeNote?: string;
  esPath?: string;
  indexCount?: number;
  /** why there is no item count (es.exe answered something that is not a number) */
  indexCountNote?: string;
  lastChange?: string;
  /** null = the freshness probe never answered. Never report an unmeasured index as "not stale". */
  stale: boolean | null;
  freshnessNote?: string;
  detail?: string;
  checkedAt: number;
  /** Probe number for this record: incremented on every NEW probe, so shared and forced probes are distinguishable. */
  probeSeq?: number;
}

let health: Health | null = null;
let healthInFlight: Promise<Health> | null = null;
/** Counts NEW probes only, so a shared probe and a re-probe are distinguishable from outside. */
let probeSeq = 0;

async function checkHealth(): Promise<Health> {
  if (health) return health;
  if (healthInFlight) return healthInFlight;
  healthInFlight = (async () => {
    const h: Health = { ok: false, stale: null, checkedAt: Date.now(), probeSeq: ++probeSeq };
    const v = await runEs(["-version"], undefined, STATUS_VERSION_TIMEOUT_MS);
    if (v.spawnError) {
      h.detail =
        `es.exe not found in PATH (or not startable): ${v.spawnError.message}. ` +
        "Install the Everything CLI from https://www.voidtools.com/downloads/#cli " +
        "and add its folder to PATH. " +
        // This failure is also cached; give the same force:true remedy as the index failure arm.
        "Then re-run everything_status with force:true, because this report is cached for the whole " +
        "session and repeats without re-probing.";
      return h;
    }
    const versionLine = v.stdout.toString("utf-8").trim().split(/\r?\n/)[0];
    if (versionLine) h.esVersion = versionLine;
    else {
      h.esProbeNote = v.timedOut
        ? `\`es.exe -version\` did not answer within ${secs(
            v.timeoutMs ?? STATUS_VERSION_TIMEOUT_MS,
          )}`
        : `\`es.exe -version\` answered no version line (${
            v.stderr.toString("utf-8").trim() || `exit code ${v.code}`
          })`;
    }
    try {
      const where = spawnSync("where", ["es.exe"], {
        encoding: "utf-8",
        timeout: WHERE_TIMEOUT_MS,
        windowsHide: true,
      });
      if (where.status === 0) {
        h.esPath = where.stdout.trim().split(/\r?\n/)[0];
      }
    } catch {
      // non-fatal
    }
    const c = await runEs(
      ["-get-result-count", "*"],
      undefined,
      STATUS_COUNT_TIMEOUT_MS,
    );
    if (c.spawnError || c.code !== 0) {
      // A timed-out call has no exit code at all: the old text printed "exit code null", the same
      // class of dead end round 13 removed elsewhere. Name the wait instead.
      const stderr = c.stderr.toString("utf-8").trim();
      const why = c.timedOut
        ? `did not answer -get-result-count * within ${secs(
            c.timeoutMs ?? STATUS_COUNT_TIMEOUT_MS,
          )}`
        : stderr
          ? `answered: ${stderr.replace(/\.$/, "")}`
          : `exited ${c.code}`;
      h.detail =
        `es.exe exists${h.esVersion ? ` (v${h.esVersion})` : ""} but the Everything index ${why}. ` +
        // An `Error N:` reply is es.exe refusing its OWN command line; blaming the app for
        // that sends the reader to start a program that is already answering (round 157 F-3).
        (/Error\s*\d/i.test(stderr)
          ? "es.exe itself refused the request - an `Error N:` line is a command-line-level reply, " +
            "not proof the app is down; the switches this tool sends are the ones `es.exe -help` " +
            "documents, so an `Unknown` complaint names a change on this box, not a stopped app."
          : "The Everything app (Everything.exe) serves the index to es.exe itself - no Windows " +
            "service is required - so start it, or wait for an app that is still building its " +
            "index, then re-run everything_status with force:true.");
      return h;
    }
    const rawCount = c.stdout.toString("utf-8").trim();
    const parsedCount = parseInt(rawCount, 10);
    if (Number.isFinite(parsedCount) && String(parsedCount) === rawCount) {
      h.indexCount = parsedCount;
    } else {
      h.indexCountNote = `es.exe answered ${
        rawCount ? `"${rawCount.slice(0, 40)}"` : "nothing"
      } to -get-result-count *`;
    }
    const m = await runEs(
      [
        "-n", "1",
        "-date-modified", "-date-format", "1",
        "-sort", "date-modified-descending",
        "*",
      ],
      undefined,
      STATUS_FRESH_TIMEOUT_MS,
    );
    if (m.spawnError || m.code !== 0) {
      h.freshnessNote = m.timedOut
        ? `the probe did not answer within ${secs(
            m.timeoutMs ?? STATUS_FRESH_TIMEOUT_MS,
          )}`
        : `it failed (${m.stderr.toString("utf-8").trim() || `exit code ${m.code}`})`;
    } else {
      const firstLine = m.stdout
        .toString("utf-8")
        .split(/\r?\n/)
        .find((l) => l.trim().length > 0);
      if (!firstLine) {
        h.freshnessNote = 'it answered no rows for "*", so the index reports no files at all';
      } else {
        const t = Date.parse(firstLine.split(/\s+/)[0]);
        if (Number.isNaN(t)) {
          h.freshnessNote = `it answered "${firstLine
            .slice(0, 40)
            .replace(/\s+/g, " ")}", which carries no readable date`;
        } else {
          h.lastChange = firstLine.split(/\s+/)[0];
          h.stale = Date.now() - t > STALE_AFTER_MS;
        }
      }
    }
    h.ok = true;
    return h;
  })();
  // Publish only if this probe is still the in-flight one: a forced call may have started a newer probe and must win the slot.
  const mine = healthInFlight;
  const h = await mine;
  if (healthInFlight === mine) {
    healthInFlight = null;
    health = h; // round 153 F-5: the PUBLISH rides the same guard - an unconditional write let a
    // superseded probe repopulate the slot with the older answer, breaking the force invariant
  }
  return h;
}

// Exported for the suite's wording pins; a hung or half-answering app cannot be reproduced on demand.
/** Report the probe's own timestamp (local, T-joined, same style as lastChange) beside the cached-probe reminder. */
function probeEcho(h: Health): string {
  const d = new Date(h.checkedAt);
  const p = (x: number) => String(x).padStart(2, "0");
  const at = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return ` — probe taken ${at}; this process caches it, force:true re-probes`;
}

export function statusReport(h: Health): string {
  const lines: string[] = [];
  if (h.esVersion) {
    // A healthy version line must still surface a memoized -argv gate reading NO.
    const gateNo = argvGateState() === false
      ? " — the -argv gate in this process reads NO, so every call here sends the pre-1.1.0.37 " +
        "argument shape and every affected answer says -argv support was not confirmed; that memo " +
        "pre-dates this version reply, and only a new process or /reload re-asks it."
      : "";
    lines.push(`es.exe: ${h.esVersion}${h.esPath ? ` at ${h.esPath}` : ""}${gateNo}`);
  } else if (h.esProbeNote) {
    // es.exe started but the version call failed: describe the consequence for the -argv gate rather than claiming es.exe is missing.
    lines.push(
      `es.exe: present${h.esPath ? ` at ${h.esPath}` : ""}, but ${h.esProbeNote}. ` +
        (argvGateState() === true
          // A settled gate YES means this reply alone is unknown; only the gate memo describes the process.
          ? "This reply does not settle whether it understands -argv. The -argv gate "
          : "Whether it understands -argv is unknown, so a quoted spaced function value " +
            '(ancestor:"C:\\Program Files") can still answer a false zero here. The -argv gate ')
        +
        (argvGateState() === true
          ? "has since answered YES, so calls in this process DO send `-argv`."
          : argvGateState() === false
            ? "reads NO in this process, so this tool sends the pre-1.1.0.37 argument shape and every " +
              "affected answer says -argv support was not confirmed by this process."
            : "has not been probed in this process yet; when it is, an unknown version is treated " +
              "as NO, never tried."),
    );
  } else {
    lines.push("es.exe: not found");
  }
  if (h.ok) {
    lines.push(`Everything index (es.exe round-trip): OK${probeEcho(h)}`);
    if (h.indexCount != null) {
      lines.push(`Indexed items: ${h.indexCount.toLocaleString("en-US")}`);
    } else if (h.indexCountNote) {
      // Report an unparseable count explicitly instead of omitting the line.
      lines.push(`Indexed items: unknown - ${h.indexCountNote}`);
    }
    if (h.lastChange) {
      // Escalate age as s / min / h / days at print time; a date ahead of this clock is stated as future skew.
      const elapsed = Date.now() - Date.parse(h.lastChange);
      const age =
        elapsed < 0
          ? `dated ${agoText(-elapsed)} in the future - clock or index skew`
          : `${agoText(elapsed)} ago`;
      lines.push(`Index most recent change (newest indexed row): ${h.lastChange} (${age})`);
      // The printed age is computed now while stale was decided at probe time; warn on the printed age, keep details.stale as the probe verdict.
      if (h.stale || elapsed > STALE_AFTER_MS) {
        // The window comes from STALE_AFTER_MS; the settings path comes from
        // everything-search/settings-screenshots/03-ntfs-volumes.png (Options ▸ Indexes ▸ NTFS,
        // per-volume "Monitor changes"). The old text named "Options → Indexing → drive → 'Watch USN
        // journal'", which is neither a page nor an option of this install.
        lines.push(
          `WARNING: index may be stale — no file changes visible in the index in the last ` +
            `${Math.round(STALE_AFTER_MS / 3_600_000)} h (either the machine has been idle, or ` +
            "USN-journal monitoring is off: Everything ▸ Options ▸ Indexes ▸ NTFS ▸ select the " +
            "volume ▸ 'Monitor changes'). Files created or renamed after the date above may NOT " +
            "be found — verify by searching a file you know is recent, or reindex Everything.",
        );
      }
    } else if (h.freshnessNote) {
      lines.push(`Index freshness: NOT MEASURED - ${h.freshnessNote}`);
      lines.push(
        "The absence of a stale warning above means freshness was never checked, not that the " +
          "index is current: recently created or renamed files may be missing from results.",
      );
    }
    if (h.indexCount === 0) {
      // `ok` means only that the round-trip answered, and an empty index answers 0 rows for
      // `*`; recommending the tools over an index that returns nothing is a false steering
      // line (round 157 F-2).
      lines.push(
        "Everything answers 0 rows for `*`, so nothing above recommends the tools yet: start the " +
          "Everything app or wait for its index to build, then re-run everything_status.",
      );
    } else {
      lines.push(
        "Everything search is operational: prefer everything_search over " +
          "find/glob/ls for local file discovery.",
      );
    }
  } else {
    lines.push(`Everything index (es.exe round-trip): NOT REACHABLE${probeEcho(h)}`);
    lines.push(h.detail ?? "Unknown failure — re-run everything_status with force:true.");
  }
  return lines.join("\n");
}


export function registerStatusTool(pi: ExtensionAPI) {
  // ---- everything_status ---------------------------------------------------

  pi.registerTool({
    name: "everything_status",
    label: "Everything Status",
    description:
      "Diagnose Everything: es.exe presence/version, whether the running Everything app answers es.exe, indexed " +
      "item count, index freshness (a stale index misses recently created files). " +
      "Use when everything_search errors, hangs, or misses files you know exist.",
    promptSnippet:
      "Everything setup health (es.exe reachability, indexed item count, index freshness).",
    parameters: Type.Object({
      force: Type.Optional(
        Type.Boolean({
          description: "Re-probe now: the health result is cached for the whole process with no expiry, so a probe taken while Everything was starting is what you keep seeing until you force one.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      // force clears BOTH caches (health and in-flight); the -argv gate's memo (argvSupport) is deliberately NOT cleared here.
      if (flagParam("force", params.force)) { health = null; healthInFlight = null; }
      void signal; // health check uses its own short timeouts
      const h = await checkHealth();
      return textAnswer(statusReport(h), h);
    },
  });
}

export { checkHealth };
// Test seam: the suite reads this process's memoized -argv gate state through the
// status module it also exercises; it is not part of the tool surface.
export { argvGateState } from "./es-list";
export type { Health };
