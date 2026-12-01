// Shared candidate shape (move-only split of learn.ts).
import type { ReflexEvent } from "../../types";

export interface Candidate {
 on: ReflexEvent;
 field: string;
 source: string;
 body: string;
 /** provenance: when learned, from which tool, keyed on which signature */
 tool: string;
 ts: number;
 sig: string;
 /**
  * True when any evidence row (error, fix command, fix result, correction pair) lacks a
  * `root`. Rootless legacy rows prove no worktree, so the candidate can only be stored
  * lane-less — stamping the current lane would let it replay in the wrong worktree (#8).
  */
 rootless: boolean;
 /** writer session that produced a remedy (fix / path fix) or correction; stuck hints carry none */
 segment?: string;
 /** admission counts shown in the proposal reason (SPEC §10.1) */
 evidence?: string;
}
