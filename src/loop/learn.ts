// Deterministic log mining — no LLM. Every candidate is a shadow `once: session` inject (SPEC §10.1):
//   fix:        same-signature error ≥2×, then a RELATED reusable successful command (≤3 same-session
//               rows); a narrowed rerun of the failing test runner is verification, never the fix (#36):
//               output-only flags and one trailing read-only filter pipe ride along (#42)
//   path fix:   same-signature error ≥2× from a path tool (edit/write), resolved by another tool touching
//               the same file before a successful retry
//   prevention: the failing command shape fails reliably (≥3 calls, ≥60% errors) and the fix avoids it —
//               an `on: tool` hint that fires on the shape itself, before its error repeats
//   stuck:      one identical call failed ≥3× in a row in one session and no fix candidate was admitted
//               shift-left: a HAND-WRITTEN stop guard blocked in ≥3 sessions — its requirement injected at
//               prompt time (a learned unneeded-stop block is conditional and never shift-lefts, #180)
//   correction: a correction-looking prompt within 2 rows after a tool row (cleaned instruction)
//   chain:      a recovery took several commands and the SAME ordered steps recurred in ≥2 sessions —
//               the fix names all of them, not only the last (#59)
//   start-up:   one failing command has the same setup steps in ≥2 sessions (a recovery, or a first run
//               that already passed after that setup) and failed at least once — injected at the first
//               prompt, so the next session skips the failing run (#59)

// Public surface of the miner. The implementation lives in src/loop/learn/*.ts; every export below is unchanged.
export { SESSION_BOUND, WORD, cleanCommand, compileSessionBound, isSessionBound, tokens, ENV_ASSIGN, type SessionBoundMatcher } from "./learn/command.ts";
export { escapeRegex, failureEvidence, errorSignature, errorPattern } from "./learn/signature.ts";
export { callKey, resultAfter, rooted, RECOVERY_SPAN, deltaBody } from "./learn/semantic.ts";
export { ADMIT_SESSIONS, ADMIT_SUCCESS_SHARE, PREVENT_FAIL_SHARE, DELTA_RECOVERY_SHARE, type Rejection } from "./learn/admission.ts";
export { CORRECTION } from "./learn/mine.ts";
export { identityDigest, rejectedIdentities, ownRows } from "./learn/identity.ts";
export { renderLearned, learnedPath } from "./learn/render.ts";
export { STOP_LEARNED_CAP } from "./learn/stop.ts";
export { learn } from "./learn/propose.ts";
