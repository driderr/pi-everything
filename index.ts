/**
 * everything-search — pi extension wrapping the Everything search engine (es.exe).
 *
 * Recreates the CodingRookie98/everything-search skill (MIT) as native pi tools:
 *   - everything_search      : machine-wide instant file search (name/path/ext/size/date)
 *   - everything_grep        : content search over an Everything-index file list (grep-compatible output)
 *   - everything_folder_size : recursive folder size from the index (instant)
 *   - everything_syntax      : full Everything query syntax reference (bundled syntax.md)
 *   - everything_status      : es.exe + index freshness diagnostics
 *
 * Deploy: copy this folder to ~/.pi/agent/extensions/everything-search/
 * Requires (Windows): es.exe in PATH and the Everything app running (no Windows service).
 *
 * Implementation notes (verified live against es 1.1.0.37 + Everything 1.5.0.1423):
 *   - es.exe stdout uses the environment OEM codepage (lossy for non-ASCII).
 *     Results are therefore ALWAYS captured via -export-txt / -export-tsv /
 *     -export-csv (UTF-8) into a temp file, read, then deleted.
 *   - Sort direction must be hyphen-joined ("size-descending"); a space
 *     ("size descending") silently turns the direction into a second search
 *     term and returns no results. We always pass an explicit direction.
 *   - -n N fetches N items; pagination = fetch offset+limit, slice locally.
 *   - `-n` bounds BOTH metadata replies: measured on C:\\tmp\\esq82-fix, `-argv -n 1|5|500 -get-result-count ext:png`
 *     answered 1, 5, 500 against 68,333 with no `-n`, and `-n 0` returned the 2^64-1 sentinel. Every metadata
 *     call here passes no `-n`, so its count is the query's total; never combine `-n` with one.
 *   - -get-total-size returns 2^64-1 for zero-result queries (1.5 beta bug) —
 *     guarded in totalSizeOf(): the sentinel string is reported as 0.
 *   - -export-tsv requires 1.5-era es.exe; on exit code 6 (unknown switch)
 *     details mode falls back to -export-csv + csvLineToTabs() so the
 *     extension also works with es.exe from the Everything 1.4 era.
 *   - -add-columns validates property names ("Error 4: Unknown column");
 *     only the live-verified COLUMN_ALLOWLIST is exposed to callers.
 *   - Several 1.5 search functions are inert or dead on this box: dupe-min/max/count/
 *     from and max-threads parse but remove NOTHING (you get an unfiltered set);
 *     to-number/to-integer/hex/si: and entity-OR return 0; child-count/child-file-
 *     count/descendant-count are folder-valued (a files-only partner is an empty
 *     intersection, not a dead term). Class table with counts:
 *     syntax.md, "Function support on this machine (re-measured 2026-11-04)".
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSearchTool } from "./search-tool";
import { registerGrepTool } from "./grep-tool";
import { registerFolderTool } from "./folder-tool";
import { registerSyntaxTool } from "./syntax-tool";
import { checkHealth, registerStatusTool } from "./status-tool";

export default function (pi: ExtensionAPI) {
  if (process.platform !== "win32") return;

  pi.on("session_start", () => {
    void checkHealth();
  });

  registerSearchTool(pi);
  registerGrepTool(pi);
  registerFolderTool(pi);
  registerSyntaxTool(pi);
  registerStatusTool(pi);
}
