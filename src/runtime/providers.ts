// Bounded fail-safe helpers for HostProvider invocation (SPEC §12.2).
// Host-neutral: no host adapter imports.
import type { FlowClaim, HostProvider, HostProviderContext, Reflex, SessionEntry, Signal } from "../types.ts";

export const DEFAULT_PROVIDER_TIMEOUT_MS = 3_000;

/**
 * Invoke an async or sync provider hook bounded by `timeoutMs`.
 * Sync throws, async rejections, and timeouts all settle cleanly to `fallback`.
 */
export async function runBounded<T>(fn: () => Promise<T> | T, timeoutMs: number, fallback: T): Promise<T> {
 let timer: ReturnType<typeof setTimeout> | undefined;
 try {
  const ms = Number.isFinite(timeoutMs) ? Math.min(2_147_483_647, Math.max(1, timeoutMs)) : DEFAULT_PROVIDER_TIMEOUT_MS;
  const work = Promise.resolve().then(fn);
  const timeout = new Promise<T>((resolve) => {
   timer = setTimeout(() => resolve(fallback), ms);
  });
  return await Promise.race([work, timeout]);
 } catch {
  return fallback;
 } finally {
  if (timer !== undefined) clearTimeout(timer);
 }
}

/** Validate and normalize an untrusted FlowClaim into a fresh plain object, failing closed on bad/throwing values. */
export function sanitizeClaim(raw: unknown): FlowClaim | undefined {
 try {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const thread = rec.thread;
  if (typeof thread !== "string" || thread.length === 0) return undefined;
  const task = rec.task;
  if (task !== undefined && (typeof task !== "string" || task.length === 0)) return undefined;
  return task !== undefined ? { thread, task } : { thread };
 } catch {
  return undefined;
 }
}

/** Safe presence check for a provider hook property, guarding throwing getters or nullish entries. */
export function hasProviderHook(
 providers: readonly HostProvider[],
 hook: "getClaim" | "beforeBlock" | "blockForTool" | "keepBlockedForTurn" | "observeExternalFlow",
): boolean {
 for (const p of providers) {
  try {
   if (typeof p?.[hook] === "function") return true;
  } catch { /* ignore throwing provider getter */ }
 }
 return false;
}

/** Synchronous tool exemption check; any provider throw fails closed (`false`). */
export function safeExemptTool(
 providers: readonly HostProvider[],
 rule: Reflex,
 signal: Signal,
 ctx?: HostProviderContext,
): boolean {
 for (const p of providers) {
  try {
   const exemptTool = p?.exemptTool;
   if (typeof exemptTool !== "function") continue;
   if (exemptTool.call(p, rule, signal, ctx) === true) return true;
  } catch {
   // Fail closed: a throwing exemptTool never exempts the rule.
  }
 }
 return false;
}

/** Synchronous tool block marking; a throwing callback is treated as no match (`false`). */
export function safeBlockForTool(
 providers: readonly HostProvider[],
 rule: Reflex,
 signal: Signal,
): boolean {
 for (const p of providers) {
  try {
   const blockForTool = p?.blockForTool;
   if (typeof blockForTool !== "function") continue;
   if (blockForTool.call(p, rule, signal) === true) return true;
  } catch {
   // Treated as no match: a throwing blockForTool does not mark the rule as firing.
  }
 }
 return false;
}

/** Keep a spent tool block armed for this host turn; any provider throw fails closed (`false`). */
export function keepBlockedForTurn(
 providers: readonly HostProvider[],
 rule: Reflex,
): boolean {
 for (const p of providers) {
  try {
   const keep = p?.keepBlockedForTurn;
   if (typeof keep !== "function") continue;
   if (keep.call(p, rule) === true) return true;
  } catch {
   // Fail closed: a throwing hook does not keep a spent rule active.
  }
 }
 return false;
}

export async function notifyOnSignal(
 providers: readonly HostProvider[],
 signal: Signal,
 rawEvent: unknown,
 ctx: HostProviderContext,
 timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
): Promise<void> {
 for (const p of providers) {
  let expired = false;
  const scopedIsCurrent = () => !expired && ctx.isCurrent();
  const scopedCtx: HostProviderContext = {
   ...ctx,
   isCurrent: scopedIsCurrent,
   ...(ctx.persist
    ? {
       persist: (customType, data) => {
        if (scopedIsCurrent()) ctx.persist!(customType, data);
       },
      }
    : {}),
   ...(ctx.warn
    ? {
       warn: (message) => {
        if (scopedIsCurrent()) ctx.warn!(message);
       },
      }
    : {}),
  };
  try {
   const onSignal = p?.onSignal;
   if (typeof onSignal !== "function") continue;
   const pending = onSignal.call(p, signal, rawEvent, scopedCtx);
   if (pending && typeof (pending as PromiseLike<unknown>).then === "function") {
    const settled = await runBounded(
     () => Promise.resolve(pending).then(() => true),
     timeoutMs,
     false,
    );
    if (!settled) expired = true;
   }
  } catch { /* provider errors never crash host */ }
 }
}

export function restoreProviders(
 providers: readonly HostProvider[],
 entries: readonly SessionEntry[],
 ctx: HostProviderContext,
): void {
 for (const p of providers) {
  try {
   const onRestore = p?.onRestore;
   if (typeof onRestore !== "function") continue;
   onRestore.call(p, entries, ctx);
  } catch { /* provider errors never crash host */ }
 }
}

export function resetProviders(
 providers: readonly HostProvider[],
 ctx: HostProviderContext,
): void {
 for (const p of providers) {
  try {
   const onReset = p?.onReset;
   if (typeof onReset !== "function") continue;
   onReset.call(p, ctx);
  } catch { /* provider errors never crash host */ }
 }
}

export function collectClaim(
 providers: readonly HostProvider[],
 ctx: HostProviderContext,
): FlowClaim | undefined {
 for (const p of providers) {
  try {
   const getClaim = p?.getClaim;
   if (typeof getClaim !== "function") continue;
   const claim = sanitizeClaim(getClaim.call(p, ctx));
   if (claim) return claim;
  } catch { /* ignore failing provider */ }
 }
 return undefined;
}
