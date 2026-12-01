import { hostProfile } from "../core/hosts.ts";
import type { ToolResultEvent } from "@oh-my-pi/pi-coding-agent";

const TEMPORARY_SHELL_NOTICE = "Ran in a temporary shell while the session shell is busy with another command: session variables and functions were unavailable, and nothing set here persists.";

/** Bash calls Reflex let through whose results have not arrived, and which of them overlapped.
 * OMP runs a bash call in a temporary shell only while its session shell is busy, so a call that
 * never overlapped another bash call Reflex admitted cannot carry an authentic shell-only notice.
 * A session shell held by something Reflex never saw (a background job) is not tracked: such a
 * result stays unnormalized, which fails closed. Cleared each turn: by then every call of the
 * previous response has resulted, so a call admitted here but blocked later cannot leak.
 */
export function createShellTracker() {
 const running = new Set<string>();
 const overlapped = new Set<string>();
 return {
  admit(tool: string, call: string | undefined): void {
   if (tool !== "bash" || call === undefined) return;
   if (running.size > 0) {
    overlapped.add(call);
    for (const other of running) overlapped.add(other);
   }
   running.add(call);
  },
  /** Consume a call at its result; true when it overlapped another admitted bash call. */
  settle(call: string | undefined): boolean {
   if (call === undefined) return false;
   const was = overlapped.has(call);
   running.delete(call);
   overlapped.delete(call);
   return was;
  },
  clear(): void {
   running.clear();
   overlapped.clear();
  },
 };
}

/** Remove known OMP Bash suffixes only when host metadata corroborates them.
 * - `Wall time: …` requires `wallTimeNoticeEmitted: true` and must match `wallTimeMs`; the
 *   temporary-shell notice may follow it.
 * - A shell-only notice (no wall-time line, `wallTimeNoticeEmitted: false`) is removed only for a
 *   call that overlapped another bash call (`overlapped`); the host exposes no temporary-shell flag.
 * - `[Some lines truncated to N bytes. …]` (appended last, after the wall-time line) requires
 *   matching host column-truncation metadata for the byte width, artifact and line range.
 * The caller still requires a bound, trusted from: tool and a trailing atomic FACT block.
 * Raw result logs, ordinary rule matching, and the model's output are never rewritten.
 */
function record(value: unknown): Record<string, unknown> | undefined {
 return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function matchesColumnNotice(value: unknown, notice: RegExpMatchArray): boolean {
 const column = record(value);
 const lines = record(column?.lines);
 const [, width, localArtifact, legacyArtifact, firstLine, lastLine] = notice;
 const artifact = localArtifact ?? legacyArtifact;
 const first = Number(firstLine);
 const last = Number(lastLine ?? firstLine);
 return column?.unit === "bytes" && column.maxColumn === Number(width)
  && (column.artifactId === artifact || column.artifactId === Number(artifact))
  && lines?.first === first && lines?.last === last
  && (lastLine === undefined || last > first);
}

export function flowResultText(event: ToolResultEvent, text: string, overlapped: boolean): string {
 if (hostProfile("omp").flowResultNormalization !== "omp-bash-metadata-v1") return text;
 const details = event.details;
 if (event.toolName !== "bash" || event.isError || !details
  || typeof details.wallTimeMs !== "number" || !Number.isFinite(details.wallTimeMs)
  || details.wallTimeMs < 0 || typeof details.wallTimeNoticeEmitted !== "boolean"
  || details.timedOut || details.async || (details.exitCode !== undefined && details.exitCode !== 0)) return text;

 let normalized = text.replace(/\r\n/g, "\n").trimEnd();
 const columnNotice = normalized.match(/\n\n\[Some lines truncated to ([1-9]\d*) bytes\. Use (?:local:\/\/(\d+)\.log|artifact:\/\/(\d+)):raw:([1-9]\d*)-\4 to read line \4 whole(?:; cut lines run to line ([1-9]\d*), each read the same way)?\]$/);
 let stripped = text;
 if (columnNotice) {
  const nested = record(record(details.meta)?.limits)?.columnTruncated;
  const legacy = record(details.limits)?.columnTruncated;
  if ((nested === undefined && legacy === undefined)
   || (nested !== undefined && !matchesColumnNotice(nested, columnNotice))
   || (legacy !== undefined && !matchesColumnNotice(legacy, columnNotice))) return text;
  normalized = normalized.slice(0, -columnNotice[0].length);
  stripped = normalized;
 }
 const shell = normalized.endsWith(`\n${TEMPORARY_SHELL_NOTICE}`);
 const notices: string[] = [];
 if (details.wallTimeNoticeEmitted) notices.push(`Wall time: ${(details.wallTimeMs / 1000).toFixed(2)} seconds`);
 if (shell && (notices.length > 0 || overlapped)) notices.push(TEMPORARY_SHELL_NOTICE);
 if (notices.length === 0) return stripped;
 const suffix = `\n\n${notices.join("\n")}`;
 return normalized.endsWith(suffix) ? normalized.slice(0, -suffix.length) : stripped;
}
