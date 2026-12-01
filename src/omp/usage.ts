import type { ExtensionContext, SessionEntry, SessionManager, TurnEndEvent } from "@oh-my-pi/pi-coding-agent";
import { aggregateUsage, normalizeUsage, validUsageNumber } from "../loop/usage.ts";
import type { UsageObservation } from "../loop/usage.ts";
import { hostProfile } from "../core/hosts.ts";

/** The selected branch is the only usage source. turn_end payloads identify callbacks,
 * never provide a second set of charges. Session entry ids survive host replays/revisions. */
export class OmpUsage {
 private binding: {
  writer: string;
  manager: SessionManager;
  hostSession: string;
  started: number;
  inherited: Set<string>;
  observations: Map<string, UsageObservation>;
  incomplete: boolean;
  ended: boolean;
 } | undefined;

 constructor(private readonly now: () => number = () => performance.now()) { }

 bind(writer: string, ctx: ExtensionContext, branch?: SessionEntry[]): void {
  if (hostProfile("omp").transcriptUsage !== "omp-branch") { this.binding = undefined; return; } // unknown capability: no usage collection
  const binding = {
   writer, manager: ctx.sessionManager, hostSession: "", started: this.now(),
   inherited: new Set<string>(), observations: new Map<string, UsageObservation>(), incomplete: false, ended: false,
  };
  this.binding = binding;
  try {
   binding.hostSession = binding.manager.getSessionId();
   for (const entry of branch ?? binding.manager.getBranch()) {
    if (typeof entry.id === "string" && entry.id) binding.inherited.add(entry.id);
    else if (entry.type === "message" && entry.message?.role === "assistant") binding.incomplete = true;
   }
  } catch {
   // Without a startup high-water mark we cannot distinguish inherited usage.
   binding.incomplete = true;
  }
 }

 collect(writer: string, event?: TurnEndEvent, ctx?: ExtensionContext): void {
  const binding = this.binding; // capture before invoking any host callback
  if (!binding || binding.writer !== writer || binding.ended) return;
  try {
   if (binding.manager.getSessionId() !== binding.hostSession) {
    binding.incomplete = true;
    return;
   }
   if (ctx && ctx.sessionManager.getSessionId() !== binding.hostSession) return;
   const branch = binding.manager.getBranch();
   if (this.binding !== binding || binding.writer !== writer || binding.ended) return;
   const message = event?.message;
   if (message && !branch.some((entry) => entry.type === "message" && entry.message?.role === "assistant" &&
    (entry.message === message || (typeof message.responseId === "string" && message.responseId !== "" && entry.message.responseId === message.responseId)))) return;
   for (const entry of branch) {
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    if (typeof entry.id !== "string" || !entry.id) {
     binding.incomplete = true;
     continue;
    }
    if (binding.inherited.has(entry.id)) continue;
    // A finalized snapshot replaces this id's prior usage, even when a revision
    // loses a field. Never retain an earlier complete price/token observation.
    binding.observations.set(entry.id, entry.message.stopReason
     ? normalizeUsage("omp", entry.message) : {});
   }
  } catch {
   // A failed final snapshot cannot certify complete coverage of the writer.
   if (this.binding === binding) binding.incomplete = true;
  }
 }

 finish(writer: string): UsageObservation & { elapsed_ms?: number } {
  const binding = this.binding;
  if (!binding || binding.writer !== writer || binding.ended) return {};
  this.collect(writer);
  if (this.binding !== binding) return {};
  binding.ended = true;
  const out: UsageObservation & { elapsed_ms?: number } = binding.incomplete ? {} : aggregateUsage(binding.observations.values());
  try {
   const elapsed = Math.floor(this.now() - binding.started);
   if (validUsageNumber(elapsed, true)) out.elapsed_ms = elapsed;
  } catch {
   // A missing monotonic observation does not invalidate token coverage.
  }
  return out;
 }
}
