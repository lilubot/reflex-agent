/** A recovery's candidate remedy: the cd-stripped command plus its lane provability. */
export interface Remedy {
 command: string;
 rootless: boolean;
}

/**
 * Issue #43: a passing retry after SEVERAL distinct successful related commands, with no
 * retry between them, proves only that the SEQUENCE repaired the error — the last command
 * alone must not be credited to the original symptom. Credit the last candidate whose
 * effect this same signature group has already demonstrated elsewhere in the log (a retry
 * after it alone passed, or failed with a new signature); with no such evidence the
 * recovery says nothing beyond the established last-candidate heuristic, which stands.
 * Never a compound or synthesized command.
 */
export function recoveryFix(trail: readonly Remedy[], demonstrated: ReadonlySet<string>): Remedy | undefined {
 for (let i = trail.length - 1; i >= 0; i--) {
  const r = trail[i]!;
  if (demonstrated.has(r.command)) return r;
 }
 return trail[trail.length - 1];
}

/**
 * The command one recovery scan PROVES: exactly one distinct candidate precedes its
 * terminal retry, so that command alone ended the original signature. Several distinct
 * candidates prove a sequence — no single command is demonstrated.
 */
export function provenCommand(trail: readonly Remedy[]): string | undefined {
 const first = trail[0]?.command;
 return first !== undefined && trail.every((r) => r.command === first) ? first : undefined;
}
