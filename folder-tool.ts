import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { EsOutcome } from "./shared";
import { COUNT_TIMEOUT_MS, ES_TIMEOUT_MS, fmtBytes, plainFormOf, textAnswer } from "./shared";
import { showParamValue, stringParam, termArgs } from "./params";
import { splitQueryTerms } from "./query-ir";
import {
  esFailureMessage, folderNotIndexedText, folderParseFailureText,
  folderZeroUnbackedText, linkChildZeroText, linkTargetLeg, zeroWitness,
} from "./notes";
import { runEs } from "./es-list";

export function registerFolderTool(pi: ExtensionAPI) {
  // ---- everything_folder_size ---------------------------------------------

  pi.registerTool({
    name: "everything_folder_size",
    label: "Everything Folder Size",
    description:
      "Recursive total size of a folder from the Everything index (instant, read off the index, with " +
      "no recursive walk of the tree). Pass an ABSOLUTE folder path - a bare folder name is refused " +
      "with its own message (es.exe itself answers 'Error 9: No results found.', which explains " +
      "nothing). " +
      "Returns human-readable + raw bytes. A junction or symlink covers the link entry " +
      "only (Everything never traverses links), so the answer names the target and sizes " +
      "it in the same reply; a link whose target is gone says the target is NOT on disk and claims no size " +
      "for it.",
    promptSnippet:
      "Recursive folder size from the Everything index.",
    parameters: Type.Object({
      path: Type.String({
        description:
          "Folder to size recursively; must be an absolute path (a bare name is refused with its own message, not es.exe's Error 9). A trailing \\ or / is stripped; forward slashes are rewritten to backslashes. A trailing space is preserved when that name exists on disk.",
      }),
    }),
    async execute(_toolCallId, params, signal) {
      // Normalise trailing separators and leading whitespace: a quoted path ending in `\` escapes the closing quote for es.exe.
      const pathSent = stringParam("path", params.path, "path");
      const rawPath = pathSent.replace(/^\s+/, "");
      let target = rawPath.replace(/[\\/]+$/, "");
      if (target === "") target = rawPath; // a bare "/" or "\" keeps what it sent
      else if (/^[A-Za-z]:$/.test(target)) target += "\\"; // drive root needs its separator
      // Everything stores backslashes; forward slashes are rewritten 1:1 so unindexed folders do not answer a silent 0.
      target = target.replace(/\//g, "\\");
      // A trailing space may be part of the real folder name; look the sent name up verbatim, then try dropping one trailing space at a time.
      let trimmedNameNote = "";
      if (/ $/.test(target)) {
        let verbatimMissing = false;
        try { statSync(target); } catch (err) { verbatimMissing = (err as NodeJS.ErrnoException)?.code === "ENOENT"; }
        if (verbatimMissing) {
          // Drop one trailing space at a time, stopping at the first real directory.
          let spaced: string | null = null;
          let cand = target;
          while (cand.endsWith(" ")) {
            cand = cand.slice(0, -1);
            let candIsDir = false;
            try { candIsDir = statSync(cand).isDirectory(); } catch { candIsDir = false; }
            if (candIsDir) { spaced = cand; break; }
          }
          if (spaced !== null) {
            trimmedNameNote =
              `\n\n[everything_folder_size: no folder named "${target}" is on disk; the total above is for ` +
              `"${spaced}", the same path with its trailing space dropped. A Windows name may legally end ` +
              `in a space or a dot, so spell such a folder exactly to size that one.]`;
            target = spaced;
          }
        }
      }
      // Everything indexes a junction/symlink as an empty folder and never traverses it; name the link and size its target separately.
      let linkTarget: string | null = null;
      let linkTargetMissing: string | null = null;
      try {
        if (lstatSync(target).isSymbolicLink()) {
          try {
            linkTarget = realpathSync(target);
          } catch {
            // Failed realpath is not proof of a dead target: ask the stored target instead, and call it dead only if that stat fails too.
            let stored: string | null = null;
            try { stored = readlinkSync(target); } catch { stored = null; }
            if (stored !== null) {
              // Strip the NT object-namespace prefix and rebuild UNC targets before statSync.
              const storedPlain = stored.startsWith("\\??\\") ? stored.slice(4) : stored;
              const uncFixed = /^UNC[\\/]/i.test(storedPlain)
                ? "\\\\" + storedPlain.replace(/^UNC[\\/]+/i, "")
                : storedPlain;
              const probe = /^[A-Za-z]:[\\/]/.test(uncFixed) || /^\\\\/.test(uncFixed)
                ? uncFixed
                : dirname(target) + "\\" + uncFixed;
              let storedStatMissing = false;
              try {
                statSync(probe);
                linkTarget = probe;
              } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                if (code === "EPERM" || code === "EACCES") linkTarget = probe; // a refused read is not proof that the target is dead
                else storedStatMissing = true; // ENOENT and other failed stats keep the dead-target reading
              }
              if (storedStatMissing) linkTargetMissing = uncFixed; // round 153 F-4: echo the path the stat actually asked
            }
          }
        }
      } catch {
        // Nothing to lstat at all: the classifier below decides from statSync.
      }
      const r = await runEs(["-get-folder-size", target], signal, ES_TIMEOUT_MS);
      if (r.spawnError || r.timedOut) throw new Error(esFailureMessage(r, target, -1, "path"));
      if (r.code !== 0) {
        // es.exe answers "Error 9: No results found." for THREE unrelated causes - a FILE path, a
        // path that does not exist, a relative name - and the generic message sent all three off to
        // everything_status, which is the one thing that cannot be wrong here (measured 2026-11-04:
        // identical text for all three, pointing at index health while the caller's own path was the
        // problem). Classified from disk instead: one statSync, no second es.exe call. Only the
        // directory-that-is-not-indexed case keeps the status pointer, because only it is an index
        // question.
        const looksAbsolute = /^[A-Za-z]:[\\/]/.test(target) || /^[\\/]{2}/.test(target);
        if (!looksAbsolute) {
          throw new Error(
            `everything_folder_size needs an ABSOLUTE path - ${showParamValue(pathSent)} is relative and Everything does not resolve relative names. Pass the full path, e.g. "C:\\Users\\you\\project".`,
          );
        }
        let st: ReturnType<typeof statSync> | null = null;
        let statRefusal: string | null = null;
        try {
          st = statSync(target);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "EPERM" || code === "EACCES") statRefusal = code;
          st = null;
        }
        if (linkTargetMissing) {
          throw new Error(
            `"${target}" is a directory LINK (junction or symlink) to "${linkTargetMissing}", and ` +
              `that target is not on disk - there is nothing to size. Everything indexes the link ` +
              `itself (as an empty folder) and never traverses it, so this is a dead link, not an ` +
              `index question: re-point or remove it.`,
          );
        }
        if (!st) {
          if (statRefusal !== null) {
            throw new Error(
              `"${target}" could not be read (locked or access denied): statSync answered ${statRefusal}, so this tool cannot tell whether it is a folder or whether it is on disk - and Everything found nothing matching it either. This is a refused read, not proof that the folder was deleted or renamed; check the path's permissions instead.`,
            );
          }
          // A leading pair of backslashes is NOT one shape. A share - \\server\share and its extended
          // \\?\UNC\ form - really does make es.exe wait for the server. \\?\C:\ and \\.\C:\ name a
          // LOCAL volume in a Windows-only spelling, so the wait sentence is false for those and the
          // plain path is the thing to re-check (F-122-1, round 122: the test before this one claimed
          // this tool had waited 7.4 s for a share in an answer it had produced in 41 ms).
          const extUnc = target.startsWith("\\\\?\\UNC\\");
          const deviceLocal = (target.startsWith("\\\\?\\") && !extUnc) || target.startsWith("\\\\.\\");
          const isShareRoot = /^\\\\/.test(target) && !deviceLocal;
          const devicePlain = deviceLocal ? target.slice(4) : "";
          throw new Error(
            `"${target}" is not on disk, and Everything found nothing matching it. Check the spelling with everything_search, or the folder may have been deleted or renamed.` +
            (isShareRoot
              ? ` It is a UNC path, so es.exe waits for the share to resolve before it answers (7.4 s ` +
                `measured 2026-11-05 for a server name that does not exist): an unreachable or misspelled ` +
                `server replies exactly like a missing folder from here.`
              : "") +
            (deviceLocal
              ? ` Its "${target.slice(0, 4)}" prefix is a Windows-only spelling of a LOCAL path, so there ` +
                `is no share to wait for here; the plain form to check is "${devicePlain}". This is a ` +
                `spelling question, not an index one, so everything_status cannot help here.`
              : ""),
          );
        }
        if (!st.isDirectory()) {
          throw new Error(
            `"${target}" is a FILE (${st.size.toLocaleString("en-US")} bytes on disk); everything_folder_size sizes a directory recursively. Pass "${plainFormOf(dirname(target))}" to size its folder, or use everything_search with details to read this file's own size.`,
          );
        }
        // Three spellings Windows accepts, the index does not: the extended-length prefix (\\?\C:\x), the
        // device prefix (\\.\C:\x), and a trailing "." (C:\x\.). All three statSync as the directory they
        // name, so left alone they reach the branch below and the caller is told C:\Program Files is
        // "outside the indexed volumes" with "Index folder size" off - both false on the indexed C: volume
        // (measured 2026-11-04, all three spellings of that folder). Name the plain form instead; string
        // work only, no second es.exe call (round 24's rule: one statSync, classify from disk).
        const plainForm = plainFormOf(target);
        const retyped = plainForm !== target &&
          (/^[A-Za-z]:[\\/]/.test(plainForm) || plainForm.startsWith("\\\\"));
        if (st !== null && st.isDirectory() && retyped) {
          throw new Error(
            `"${target}" is a directory on disk, but Everything does not index paths written that way - ` +
              `"\\\\?\\" (extended length), "\\\\.\\" (device) and a trailing '.' SEGMENT are Windows-only forms. ` +
              `Retry with the plain path "${plainForm}". This is a spelling question, not an index one, so ` +
              `everything_status cannot help here.`,
          );
        }
        // A folder created seconds ago is not in the index yet, and Nothing Found is the same reply
        // it gives for a share it will never cover. Measured 2026-11-04: a folder made 100 ms before
        // the call was answered as "outside the indexed volumes ... or Index folder size is off" -
        // both false; 22 s later the same path returned 12,345 bytes. Say the timing thing first.
        throw new Error(folderNotIndexedText(target, Date.now() - st.birthtimeMs));
      }
      const out = r.stdout.toString("utf-8").trim();
      const n = Number(out);
      if (!Number.isFinite(n) || n < 0 || String(n) !== out) {
        throw new Error(folderParseFailureText(target, out));
      }
      // The LINK case: print the index's number, then say what it is not, and size the target in the
      // same answer (one extra -get-folder-size; ~50 ms measured).
      let linkNote = "";
      let zeroLinkNote = ""; // set inside the 0-total block below (round 181 F-1)
      let linkTargetSizeBytes: number | null = null;
      if (linkTargetMissing) {
        // Measured 2026-11-04: Everything ANSWERS 0 for a junction whose target was deleted (the link
        // is an indexed folder with nothing under it), so the Error-9 classifier above never sees a
        // dead link and the tool printed a bare "0 B" for one.
        linkNote =
          `\n\n[everything_folder_size: "${target}" is a directory LINK (junction or symlink) to ` +
          `"${linkTargetMissing}", and that target is NOT on disk - the number above is the index's ` +
          `entry for the dead link itself. Re-point or remove the link; nothing here is an index question.]`;
      } else if (linkTarget) {
        let targetPart: string;
        let tStat: ReturnType<typeof statSync> | null = null;
        try {
          tStat = statSync(linkTarget);
        } catch {
          tStat = null; // raced away between realpath and stat
        }
        if (tStat && !tStat.isDirectory()) {
          // A FILE target gets its size in prose only; `linkTargetSizeBytes` stays null.
          targetPart = linkTargetLeg(linkTarget, null, tStat).part;
        } else {
          const rt = await runEs(["-get-folder-size", linkTarget], signal, ES_TIMEOUT_MS);
          const leg174 = linkTargetLeg(linkTarget, rt, null);
          linkTargetSizeBytes = leg174.bytes;
          targetPart = leg174.part;
        }
        linkNote =
          `\n\n[everything_folder_size: "${target}" is a directory LINK (junction or symlink) to ` +
          `"${linkTarget}". Everything indexes files under their real path and never traverses the ` +
          `link, so the total above describes the link entry itself - it is NOT the folder's ` +
          `contents. To size those, pass the target path.${targetPart}]`;
      }
      // A 0 total needs a witness; Three witnesses, cheapest first: childBytes > 0 (children carrying bytes), an ancestor: count of 0 while children exist, or rows below carrying bytes. Fresh folders self-heal; a permanent link shape or a LINK child (measured 2026-11-06) never does and gets its own note.
      const cancellationError = (leg?: EsOutcome) => new Error(esFailureMessage(
        leg ?? {
          stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null,
          spawnError: new Error("aborted"), aborted: "during",
        }, target, -1, "path"));
      if (n === 0 && linkTarget === null && linkTargetMissing === null) {
        if (signal?.aborted) throw cancellationError();
        let entries: string[] | null = null;
        try {
          entries = readdirSync(target);
        } catch {
          entries = null;
        }
        if (entries !== null && entries.length > 0) {
          const sep = target.endsWith("\\") ? "" : "\\";
          let childBytes = 0;
          const linkKids: string[] = [];
          for (const name of entries.slice(0, 256)) {
            try {
              // lstat BEFORE stat (round 181 F-1): a link child is a blind spot of the index itself -
              // Everything stores the link as an empty entry and never traverses it - so the bytes a
              // FOLLOWED stat reports behind it are not evidence that the index is wrong. Measured on
              // this Node (v24): lstatSync of a junction reports isSymbolicLink() true, and a plain
              // folder or file reports it false, so nothing else takes this branch.
              const ls = lstatSync(target + sep + name);
              if (ls.isSymbolicLink()) {
                linkKids.push(name);
                continue;
              }
              const cs = statSync(target + sep + name);
              if (cs.isFile()) childBytes += cs.size;
            } catch {
              // A child that vanished mid-call is not evidence either way.
            }
          }
          if (signal?.aborted) throw cancellationError();
          const under = await runEs(
            ["-get-result-count", ...termArgs([], splitQueryTerms(`ancestor:"${target}"`))],
            signal,
            COUNT_TIMEOUT_MS,
          );
          if (under.aborted) throw cancellationError(under);
          const underText = under.stdout.toString("utf-8").trim();
          const underN = /^\d+$/.test(underText) ? Number(underText) : NaN;
          const underCount = !under.spawnError && !under.timedOut && !under.aborted && under.code === 0 &&
            Number.isFinite(underN) ? underN : null;
          let contradicted = zeroWitness(childBytes, underCount, null);
          if (!contradicted && underCount !== null && underCount > 0) {
            if (signal?.aborted) throw cancellationError();
            const heavy = await runEs(
              ["-get-result-count", ...termArgs([], splitQueryTerms(`ancestor:"${target}" size:>0`))],
              signal,
              COUNT_TIMEOUT_MS,
            );
            if (heavy.aborted) throw cancellationError(heavy);
            const heavyText = heavy.stdout.toString("utf-8").trim();
            const heavyN = /^\d+$/.test(heavyText) ? Number(heavyText) : NaN;
            const heavyCount = !heavy.spawnError && !heavy.timedOut && !heavy.aborted && heavy.code === 0 &&
              Number.isFinite(heavyN) ? heavyN : null;
            contradicted = zeroWitness(childBytes, underCount, heavyCount);
          }
          if (contradicted) {
            let zst: ReturnType<typeof statSync> | null = null;
            try {
              zst = statSync(target);
            } catch {
              zst = null;
            }
            throw new Error(
              folderNotIndexedText(target, zst !== null ? Date.now() - zst.birthtimeMs : -1, true),
            );
          }
          // No witness fired, so the index's 0 stands - but when a LINK child is why, the caller has to
          // be told that the total leaves out everything behind that link (round 181 F-1, measured on
          // C:\tmp\esq181\resid: 5,000 bytes behind a junction, answered "0 B" with no note at all).
          if (linkKids.length > 0) zeroLinkNote = linkChildZeroText(target, linkKids);
        }
        if (entries === null) {
          throw new Error(folderZeroUnbackedText(target));
        }
        if (signal?.aborted) throw cancellationError();
      }
      const sizeText =
        `${target}: ${fmtBytes(n)} (${n.toLocaleString("en-US")} bytes, recursive, from index)` +
        zeroLinkNote +
        linkNote +
        trimmedNameNote;
      return textAnswer(sizeText, {
        path: target,
        sizeBytes: n,
        linkTarget,
        linkTargetSizeBytes,
        linkDeadTarget: linkTargetMissing,
      });
    },
  });
}
