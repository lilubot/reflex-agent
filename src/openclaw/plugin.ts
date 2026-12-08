// In-process OpenClaw plugin registration with multi-session ctx.sessionKey safety.
import { runHookInput, type HookOptions } from "../hooks/engine.ts";
import { plainObject } from "../hooks/tools.ts";
import { OPENCLAW_HOOK_EVENTS, openclawDialect } from "./adapter.ts";

export interface OpenClawHookContext {
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  agentId?: string;
  [key: string]: unknown;
}

export type OpenClawHookHandler = (
  event: Record<string, unknown>,
  ctx?: OpenClawHookContext,
) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;

export interface OpenClawHookOptions {
  priority?: number;
  [key: string]: unknown;
}

export interface OpenClawPluginApi {
  on(event: string, handler: OpenClawHookHandler, opts?: OpenClawHookOptions): void;
  pluginConfig?: { home?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export const BEFORE_TOOL_CALL_PRIORITY = 50;

export type OpenClawPluginOptions = HookOptions;

const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;

function safeCwd(): string | undefined {
  try {
    return process.cwd();
  } catch {
    return undefined;
  }
}

/**
 * Create an OpenClaw plugin descriptor (`{ id, name, version, register, activate }`)
 * bound to optional Reflex engine overrides (primarily for testing).
 */
export function createOpenClawPlugin(opts: OpenClawPluginOptions = {}) {
  const register = (api: OpenClawPluginApi): void => {
    if (!api || typeof api.on !== "function") return;
    const configObj = plainObject(api.pluginConfig);
    const configHome = nonEmptyStr(configObj?.home);
    const configKind = nonEmptyStr(configObj?.kind);
    const effectiveOpts: HookOptions = {
      ...opts,
      ...(opts.home === undefined && configHome !== undefined ? { home: configHome } : {}),
      ...(opts.kind === undefined && configKind !== undefined ? { kind: configKind } : {}),
    };

    for (const hookEvent of OPENCLAW_HOOK_EVENTS) {
      const handler: OpenClawHookHandler = async (rawEvent: unknown, rawCtx?: unknown) => {
        try {
          const eventObj = plainObject(rawEvent);
          if (!eventObj) return undefined;
          const ctxObj = plainObject(rawCtx) ?? {};

          const sessionKey =
            nonEmptyStr(ctxObj.sessionKey) ??
            nonEmptyStr(ctxObj.sessionId) ??
            nonEmptyStr(eventObj.sessionKey) ??
            nonEmptyStr(eventObj.sessionId) ??
            nonEmptyStr(ctxObj.session_key) ??
            nonEmptyStr(ctxObj.session_id) ??
            nonEmptyStr(eventObj.session_key) ??
            nonEmptyStr(eventObj.session_id);

          const cwd =
            nonEmptyStr(ctxObj.workspaceDir) ??
            nonEmptyStr(ctxObj.workspace_dir) ??
            nonEmptyStr(ctxObj.cwd) ??
            nonEmptyStr(eventObj.workspaceDir) ??
            nonEmptyStr(eventObj.workspace_dir) ??
            nonEmptyStr(eventObj.cwd) ??
            safeCwd();

          const merged: Record<string, unknown> = {
            ...ctxObj,
            ...eventObj,
            ...(sessionKey !== undefined ? { sessionKey } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
          };

          const result = await runHookInput(openclawDialect, hookEvent, merged, effectiveOpts);
          return result.stdout;
        } catch {
          return undefined;
        }
      };

      if (hookEvent === "before_tool_call") {
        api.on(hookEvent, handler, { priority: BEFORE_TOOL_CALL_PRIORITY });
      } else {
        api.on(hookEvent, handler);
      }
    }
  };

  return {
    id: "reflex",
    name: "Reflex",
    version: "0.3.0",
    register,
    activate: register,
  };
}

/** Register Reflex OpenClaw lifecycle hooks on the provided plugin API. */
export function register(api: OpenClawPluginApi, opts?: OpenClawPluginOptions): void {
  createOpenClawPlugin(opts).register(api);
}
