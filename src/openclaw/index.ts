// OpenClaw plugin entrypoint (`dist/reflex-openclaw.js`) and barrel exports.
import { register } from "./plugin.ts";

export {
  envPaused,
  HOST,
  JOURNAL_DAYS,
  journalDays,
  JUDGE_TYPE,
  judgeEpoch,
  OPENCLAW_HOOK_EVENTS,
  OPENCLAW_TOOL_INPUT_OPTIONS,
  openclawDialect,
  pausedFlag,
  reflexHome,
  runOpenClawHook,
  sweepJournals,
  type EngineHookEvent,
  type HookEvent,
  type HookOptions,
  type HookOutcome,
  type HookOutput,
  type HookProcessResult,
  type HookProjection,
  type OpenClawHookEvent,
} from "./adapter.ts";

export {
  createOpenClawPlugin,
  register,
  type OpenClawHookContext,
  type OpenClawHookHandler,
  type OpenClawPluginApi,
  type OpenClawPluginOptions,
} from "./plugin.ts";

export {
  installOpenClawPlugin,
  openclawExtDir,
  openclawHome,
  openclawPackageJson,
  openclawPluginManifest,
  uninstallOpenClawPlugin,
  type OpenClawInstallOptions,
  type OpenClawInstallResult,
  type OpenClawSettingsErrorCode,
} from "./settings.ts";

const reflexOpenClawPlugin = {
  id: "reflex",
  name: "Reflex",
  version: "0.3.0",
  register,
  activate: register,
};

export default reflexOpenClawPlugin;
