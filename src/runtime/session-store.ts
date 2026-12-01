// Host-neutral session-entry contract and customType constants shared across adapters.
import type { FlowFactSnapshot, FlowRunSnapshot, FlowSnapshot, FlowStackSnapshot, PauseSnapshot, SessionEntry } from "../types.ts";

export type { FlowFactSnapshot, FlowRunSnapshot, FlowSnapshot, FlowStackSnapshot, PauseSnapshot, SessionEntry };

/** Session-entry customTypes: one snapshot per flow mutation, one entry per delivered flow stop block. */
export const FLOW_TYPE = "dev.reflex.flow";
export const FLOW_STOP_TYPE = "dev.reflex.flowstop";
/** Structured record of a flow that stuck or braked: what a host turns into a machine-failure record. */
export const FLOW_STUCK_TYPE = "dev.reflex.flowstuck";
/** Session-entry customType for spent once:session allowances. */
export const SPENT_TYPE = "dev.reflex.spent";
/** Session-entry customType recording which writer session executed this branch's tool calls. */
export const WRITER_TYPE = "dev.reflex.writer";
/** Session-entry customType for branch-local pause state. */
export const PAUSE_TYPE = "dev.reflex.pause";
/** Session-entry customType for cached LLM judge decisions. */
export const JUDGE_TYPE = "dev.reflex.judge";
