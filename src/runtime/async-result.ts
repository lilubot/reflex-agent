export interface AsyncDecodedJob {
 job: string;
 type: "bash";
 state: "running" | "completed" | "failed" | "cancelled";
 text: string;
 durationMs?: number;
 /** Truncation/capture loss for this job only; peers in the same delivery are unaffected. */
 incomplete?: boolean;
}
/** `jobs` holds only Bash outputs; other job types in a valid envelope are skipped, never decoded. */
export type AsyncDecodeResult = { jobs: AsyncDecodedJob[]; reason?: never }
 | { reason: "async payload unsupported"; jobs?: never };

function record(value: unknown): value is Record<string, unknown> {
 return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Decode only the pinned Bash delivery template. No output or identity is inferred from prose. */
export function decodeAsyncResult(message: unknown): AsyncDecodeResult {
 const unsupported = { reason: "async payload unsupported" } as const;
 if (!record(message) || message.role !== "custom" || message.customType !== "async-result"
  || message.attribution !== "agent" || message.display !== true
  || typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return unsupported;
 const details = message.details;
 if (!record(details) || !record(details.meta) || !record(details.meta.source)
  || details.meta.source.type !== "report" || details.meta.source.value !== "background job delivery"
  || !Array.isArray(details.jobs) || details.jobs.length === 0) return unsupported;
 let content = message.content;
 if (Array.isArray(content)) {
  if (content.some(block => !record(block) || typeof block.type !== "string")) return unsupported;
  const texts = content.filter(block => record(block) && block.type === "text");
  if (texts.length !== 1 || !record(texts[0])) return unsupported;
  content = texts[0].text;
 }
 if (typeof content !== "string") return unsupported;
 const body = content.replace(/\r\n/g, "\n");
 if (!body.startsWith("<system-notice>\n") || !body.endsWith("\n</system-notice>")) return unsupported;
 const inner = body.slice("<system-notice>\n".length, -"\n</system-notice>".length);
 if (/<\/?system-notice\b/.test(inner)) return unsupported;
 const entries: { id: string; job?: AsyncDecodedJob }[] = [];
 const ids = new Set<string>();
 for (const entry of details.jobs) {
  if (!record(entry) || typeof entry.jobId !== "string" || !/^[A-Za-z0-9_.-]+$/.test(entry.jobId)
   || ids.has(entry.jobId) || typeof entry.type !== "string") return unsupported;
  ids.add(entry.jobId);
  if (entry.type !== "bash") { entries.push({ id: entry.jobId }); continue; }
  if (entry.status !== "running" && entry.status !== "completed" && entry.status !== "failed" && entry.status !== "cancelled") return unsupported;
  if (entry.durationMs !== undefined && (typeof entry.durationMs !== "number" || !Number.isFinite(entry.durationMs) || entry.durationMs < 0)) return unsupported;
  const job: AsyncDecodedJob = { job: entry.jobId, type: "bash", state: entry.status, text: "",
   ...(typeof entry.durationMs === "number" ? {durationMs: entry.durationMs} : {}) };
  if (record(entry.meta) && (entry.meta.truncation || entry.meta.minimized || entry.meta.artifactError
   || (record(entry.meta.limits) && entry.meta.limits.columnTruncated))) job.incomplete = true;
  entries.push({ id: entry.jobId, job });
 }
 // Every job's span is validated against the envelope, but only Bash spans are kept.
 if (entries.length === 1) {
  const [only] = entries;
  const header = inner.match(/^Background job ([A-Za-z0-9_.-]+)(?: \(([^\n]*)\))? has completed\.\n/);
  if (!header || header[1] !== only!.id) return unsupported;
  if (only!.job) {
   if (!inner.startsWith("Resume your work using the result below.\n", header[0].length)) return unsupported;
   only!.job.text = inner.slice(header[0].length + "Resume your work using the result below.\n".length);
   if (/^── Job /m.test(only!.job.text)) return unsupported;
  }
 } else {
  const header = `${entries.length} background jobs have completed. Resume your work using the results below.\n\n`;
  if (!inner.startsWith(header)) return unsupported;
  const rest = inner.slice(header.length);
  const markers = [...rest.matchAll(/^── Job ([A-Za-z0-9_.-]+)(?: \(([^\n]*)\))? ──\n/gm)];
  if (markers.length !== entries.length || markers[0]?.index !== 0
   || rest.split("\n").filter(line => line.startsWith("── Job ")).length !== markers.length) return unsupported;
  for (let i = 0; i < entries.length; i++) {
   const marker = markers[i]!;
   if (marker[1] !== entries[i]!.id) return unsupported;
   const end = markers[i + 1]?.index;
   // The template inserts one newline between jobs; retain all newlines emitted by the producer.
   if (entries[i]!.job) entries[i]!.job!.text = rest.slice(marker.index! + marker[0].length, end === undefined ? undefined : end - 1);
  }
 }
 const jobs: AsyncDecodedJob[] = [];
 for (const { job } of entries) {
  if (!job) continue;
  if (/\[(?:[^\]\n]*(?:truncat|minimiz|incomplete|capture (?:failed|error)))[^\]\n]*\]|^Full output: artifact:\/\//im.test(job.text)) job.incomplete = true;
  // Task/structured suffixes are not Bash output in the supported template.
  if (/^(?:Agent: (?:agent|history):\/\/|Structured output:)/m.test(job.text)) return unsupported;
  jobs.push(job);
 }
 return { jobs };
}

const TEMPORARY_SHELL_NOTICE = "Ran in a temporary shell while the session shell is busy with another command: session variables and functions were unavailable, and nothing set here persists.";

/** Corroboration is not authenticated provenance; raw/model-visible output is never changed. */
export function asyncResultText(job: AsyncDecodedJob, overlapped: boolean): string {
 if (job.type !== "bash" || job.state !== "completed" || typeof job.durationMs !== "number"
  || !Number.isFinite(job.durationMs) || job.durationMs < 0) return job.text;
 const text = job.text.replace(/\r\n/g, "\n");
 const shell = text.endsWith(`\n${TEMPORARY_SHELL_NOTICE}`);
 if (shell && !overlapped) return job.text;
 const candidate = shell ? text.slice(0, -TEMPORARY_SHELL_NOTICE.length - 1) : text;
 const suffix = candidate.match(/\n\nWall time: (\d+\.\d{2}) seconds$/);
 if (!suffix || Number(suffix[1]) > Math.ceil(job.durationMs / 10) / 100) return job.text;
 return candidate.slice(0, -suffix[0].length);
}
