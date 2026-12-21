import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { COLUMN_ALLOWLIST, EXTENSION_DIR, textAnswer } from "./shared";
import { flagParam } from "./params";

const SYNTAX_REF: string = (() => {
  try {
    return readFileSync(join(EXTENSION_DIR, "syntax.md"), "utf-8");
  } catch {
    return "Everything query syntax reference unavailable (syntax.md not found next to index.ts).";
  }
})();

export function registerSyntaxTool(pi: ExtensionAPI) {
  // ---- everything_syntax ---------------------------------------------------

  pi.registerTool({
    name: "everything_syntax",
    label: "Everything Syntax",
    description:
      "Everything query syntax reference — machine-verified, including what is broken " +
      "on this 1.5 beta install. Call before building non-trivial queries.",
    promptSnippet:
      "Everything query syntax reference (machine-verified; what's broken on this 1.5 beta).",
    parameters: Type.Object({
      include_columns: Type.Optional(
        Type.Boolean({
          description:
            "Also append the full 55-name property-column allowlist plus measured column caveats (the reference " +
            "body omits them; request when you need column names beyond the examples).",
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const extra = flagParam("include_columns", params.include_columns)
        ? "\n\n## Property column allowlist (all 55, verified)\n" +
          COLUMN_ALLOWLIST.join(", ") +
          "\n\nMeasured here: a missing property returns an EMPTY field - the column stays, so counts " +
          "align. A FOLDER row carries no file-type property (`extension`, " +
          "`content-type`, `file-signature` and shell media/document columns are blank there; " +
          "filesystem-native ones are not), and an `ancestor:` listing returns subdirectories FIRST, so a " +
          "shell column probed that way reads all-blank: scope to the FILE KIND. Five names " +
          "render NOTHING for any file kind sampled: `date-run`, `date-recently-changed`, `date-acquired` " +
          "(ask `date-created` instead), `lens-model`, `people`. Four fill ONLY legacy OLE documents " +
          "`word-count` 6/8 `ext:doc`, 5/5 `ext:ppt`; `line-count` 6/8 " +
          "`ext:doc`; `last-author` 6/8 `ext:doc`, 8/11 `ext:xls`, 5/5 `ext:ppt`; `slide-count` " +
          "5/5 `ext:ppt`."
        : "";
      return textAnswer(SYNTAX_REF + extra, { length: SYNTAX_REF.length + extra.length });
    },
  });
}
