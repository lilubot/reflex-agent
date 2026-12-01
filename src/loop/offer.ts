// The canonical offer/affirmation definition lives in `src/core/offer.ts` (pure): delivery (src/core/evaluate.ts)
// gates offer-shaped learned stop blocks on it, so core never imports loop policy. This path re-exports it for
// the miner (src/loop/learn/stop.ts) and the G4 base-rate counter (scripts/stop-base-rate.ts).
export * from "../core/offer";
