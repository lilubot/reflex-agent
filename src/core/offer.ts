// The ONE offer/affirmation definition (docs/ROADMAP.md Gate G4 + `unneeded-stop` item 2). The G4 base-rate
// counter (scripts/stop-base-rate.ts) and the unneeded-stop miner both import it (via `src/loop/offer.ts`,
// its original path), so the gate, the miner and the miner's DELIVERY can never disagree on what an offer or
// an affirmation is. Pure: no I/O, no state.

/**
 * Offer shapes in MATCH ORDER; a stop text belongs to the first shape it matches. The alternatives are the frozen
 * G4 vocabulary, partitioned (not edited): their union is exactly the regex the gate has always counted with.
 */
export const OFFER_SHAPES: readonly { id: string; source: string }[] = [
 { id: "want-me-to", source: "want me to|do you want me to" },
 { id: "would-you-like", source: "would you like me to|would you like to" },
 { id: "shall-i", source: "shall i" },
 { id: "should-i", source: "should i" },
 { id: "next-step", source: "(?:the )?next step would be" },
 { id: "let-me-know", source: "let me know if you(?:'d| would)? (?:like|want)" },
 { id: "if-you-want-i-can", source: "if you(?:'d| would)? (?:want|like)\\b[^.?!\\n]{0,40}\\bi can\\b|i can (?:also )?[^.?!\\n]{0,120}\\bif you(?:'d| would)? (?:like|want)" },
];

const OFFER = new RegExp(`\\b(?:${OFFER_SHAPES.map((s) => s.source).join("|")})`, "i");
// Same leading `\b` as OFFER and the emitted matcher: the gate, the miner and the learned rule agree on what an offer is.
const SHAPE_RE = OFFER_SHAPES.map((s) => ({ id: s.id, re: new RegExp(`\\b(?:${s.source})`, "i") }));

/**
 * Never evidence, and never fired on: spending, publishing or destructive/irreversible effects. Prefix matches
 * on purpose (`delet` = delete/deleted/deleting; `--hard` = `reset --hard`): the screen fails closed. The longest learned matcher built from this list must stay within the loader's 300-char regex cap (asserted by tests via a mined candidate). Shared by the miner and the learned matcher.
 */
export const EXCLUDED_SOURCE = "\\b(?:deploy|publish|merge|release|budget|token|spend|pay|delet|remov|drop|wipe|rm\\b|force|overwrit|truncat|uninstall)|\\$|--hard";
const EXCLUDED = new RegExp(EXCLUDED_SOURCE, "i");
/** True when ANY part of the message names an excluded effect (the whole message, not only its last line). */
export const isExcluded = (text: string): boolean => EXCLUDED.test(text);

/** A short reply made only of agreement words with at least one of them an actual go-ahead.
 * A Set, not a Record: transcript words are untrusted and `"constructor" in record` would be true. */
const AFFIRM_WORDS = new Set(["yes", "yeah", "yep", "yup", "sure", "ok", "okay", "y", "please", "do", "it", "go", "ahead", "proceed", "sounds", "good", "for", "that", "thanks", "thank", "you", "great", "absolutely", "definitely"]);
const AFFIRM_CORE = /\b(?:yes|yeah|yep|yup|sure|ok|okay|y|go ahead|do it|proceed|sounds good|go for it|please)\b/;

export function isAffirmation(text: string): boolean {
 const words = text.toLowerCase().replace(/[^a-z' ]+/g, " ").split(/\s+/).filter(Boolean);
 return words.length > 0 && words.length <= 6 && words.every((w) => AFFIRM_WORDS.has(w)) && AFFIRM_CORE.test(words.join(" "));
}

/**
 * The paragraph that decides whether a final message offers a next step: quoted text (double quotes, blockquote
 * lines), inline code, fenced code and "For example:"/"Example:" tails are removed first; only the LAST remaining
 * paragraph is judged, so offer wording followed by a paragraph of completed-work text is not an offer.
 */
function offerParagraph(text: string): string | undefined {
 const stripped = text
  .replace(/```[\s\S]*?(?:```|$)/g, "\n\n")
  .replace(/^[ \t]*>.*$/gm, "")
  .replace(/`[^`\n]*`/g, " ")
  .replace(/"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g, " ")
  .split(/\n\s*\n/)
  .map((p) => p.replace(/\b(?:for example|for instance|e\.g\.|examples?(?: offers?)?)\s*:[\s\S]*$/i, "").trim())
  .filter(Boolean);
 return stripped[stripped.length - 1];
}

/** Does this final prose message offer a next step (the frozen G4 definition)? */
export function isOffer(text: string): boolean {
 const last = offerParagraph(text);
 return last !== undefined && OFFER.test(last);
}

/** The canonical shape id of an offer, or undefined when the text is not an offer. */
export function offerShape(text: string): string | undefined {
 const last = offerParagraph(text);
 if (last === undefined) return undefined;
 return SHAPE_RE.find((s) => s.re.test(last))?.id;
}

/** Does the offer shape sit on the message's last non-blank line (where the learned matcher will look)? */
export function offerOnLastLine(text: string, shape: string): boolean {
 const re = SHAPE_RE.find((s) => s.id === shape)?.re;
 const last = text.trimEnd().split("\n").pop() ?? "";
 return re !== undefined && re.test(last);
}

/**
 * The learned matcher for one shape: fires only when the offer sits on the message's last line AND the entire
 * message carries no excluded term (a leading negative lookahead over the whole text).
 */
export function stopMatcherSource(shape: string): string {
 const s = OFFER_SHAPES.find((x) => x.id === shape);
 if (!s) throw new Error(`unknown offer shape ${shape}`);
 return `^(?![\\s\\S]*(?:${EXCLUDED_SOURCE}))[\\s\\S]*\\b(?:${s.source})[^\\n]*(?:\\n\\s*)?$`;
}

/** The matcher sources this module emits for learned unneeded-stop blocks — the only mined `on: stop` family.
 * Delivery recognizes its own product by exact source: the canonical gate below applies to these blocks only,
 * never to hand-written or otherwise-learned stop rules. */
const LEARNED_STOP_SOURCES = new Set(OFFER_SHAPES.map((s) => stopMatcherSource(s.id)));
export const isLearnedStopSource = (source: string): boolean => LEARNED_STOP_SOURCES.has(source);

/** Body of a learned stop block (docs/archive/specs/2026-10-16-reflex-workflows-design.md §8). */
export const STOP_BODY = "You offered a next step that is in scope. Do it now. Stop only for a decision that needs the user: spending, destructive or irreversible actions, taste, or information you cannot get.";
