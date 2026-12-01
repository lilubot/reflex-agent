import type { SkillDirectiveRule, SkillProfile } from "../types.ts";

export interface Unit { line: number; text: string }

export interface IRStep {
 name: string; // kebab-case
 command: string; // the literal command that performs and completes this step, as written in the skill
 tool?: string; // optional tool matcher override (e.g. "edit|write|ast_edit" or "bash")
 path?: string; // optional path matcher regex for comma-AND act:
 success?: string; // literal output text that appears only when the step succeeded
 fail?: string; // literal output text for red-green fail: transition
 requires?: string; // literal text the command line must contain to count
 idempotent: boolean; // safe to repeat later (a check or test run), so later steps must not refuse it
 mayFail?: boolean; // expected to fail when run: folds into next step unless redGreen is true
 redGreen?: boolean; // emit explicit fail: -> ok: red-green transitions instead of folding mayFail
 readOnly?: boolean; // emit read: + sets: (with optional source:) when factStrategy === "source"
 source?: string; // literal direct-command argv prefix for declared source read
 enforce?: boolean; // false: guidance only, its body folds into the next step
 admit?: string[]; // extra commands admitted while this step is current
 body: string; // <= 380 chars: what to do now
 cites: number[];
}

export interface IRBlock {
 command: string;
 tool?: string;
 path?: string;
 unless?: string;
 when?: string;
 action?: "block" | "ask";
 body: string;
 cites: number[];
 enabled?: boolean;
}

export interface IRMoment {
 output: string;
 body: string;
 cites: number[];
}

/** The IR the classifier/model drafts. Commands and markers are literals that must appear verbatim in the cited lines. */
export interface IR {
 trigger: string[]; // 1-6 lowercase words from the skill description that a request for this skill would contain
 steps: IRStep[];
 done: { body: string; cites: number[] };
 blocks: IRBlock[]; // forbidden commands ("never X"); unless = literal that makes it allowed
 moments: IRMoment[]; // tool output text that calls for a specific action
 residual: string[]; // skill lines that are knowledge with no moment (kept as text, not compiled)
 loop?: { from: string; to: string; until: string }; // steps from..to repeat per item
 profile?: SkillProfile;
 directiveRules?: SkillDirectiveRule[];
}

// Compiled thin pointers separate frontmatter and body with a blank line.
export const THIN_POINTER_FRONTMATTER = /^---\n([\s\S]*?)\n---(?:\n\n?|$)/;

export const STATE_CHANGING = /^(?:git\s+(?:commit|push|tag|merge|rebase)|gh\s+pr\s+(?:create|ready|merge)|npm\s+publish)\b/;

export const VERB_COMMANDS: Record<string, RegExp> = Object.assign(Object.create(null), {
 "git commit": /\bcommit/i,
 "git push": /\bpush/i,
 "git tag": /\btag\b/i,
 "gh pr ready": /\bready\b/i,
 "gh pr merge": /\bmerge\b/i,
});

export const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const cmdRe = (cmd: string) => {
 const t = cmd.trim();
 return t ? t.split(/\s+/).map((w) => esc(w).replace(/,/g, "\\,")).join("\\s+") : "";
};
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "step";
export const clip = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…");

export function splitSegments(cmd: string): { segs: string[]; seps: string[]; segStarts: number[] } {
 const segs: string[] = [];
 const seps: string[] = [];
 const segStarts: number[] = [];
 let start = 0;
 let i = 0;
 let quote = "";
 while (i < cmd.length) {
  const ch = cmd[i]!;
  if (quote) {
   if (ch === "\\" && quote === '"' && i + 1 < cmd.length) { i += 2; continue; }
   if (ch === quote) quote = "";
   i++;
   continue;
  }
  if (ch === "\\" && i + 1 < cmd.length) { i += 2; continue; }
  if (ch === '"' || ch === "'") {
   quote = ch;
   i++;
   continue;
  }
  let sep = "";
  if (cmd.startsWith("&&", i)) sep = "&&";
  else if (cmd.startsWith("||", i)) sep = "||";
  else if (ch === ";" || ch === "|" || ch === "\n") sep = ch;
  if (sep) {
   const rawSeg = cmd.slice(start, i);
   const seg = rawSeg.trim();
   if (seg) {
    segs.push(seg);
    segStarts.push(start + (rawSeg.length - rawSeg.trimStart().length));
    seps.push(sep);
   }
   i += sep.length;
   start = i;
   continue;
  }
  i++;
 }
 const rawTail = cmd.slice(start);
 const tail = rawTail.trim();
 if (tail) {
  segs.push(tail);
  segStarts.push(start + (rawTail.length - rawTail.trimStart().length));
 } else if (seps.length >= segs.length && seps.length > 0) {
  seps.pop();
 }
 return { segs, seps, segStarts };
}

export function tokenizeCommandWords(seg: string): string[] {
 const words: string[] = [];
 let cur = "";
 let quote = "";
 let i = 0;
 while (i < seg.length) {
  const ch = seg[i]!;
  if (quote) {
   cur += ch;
   if (ch === "\\" && quote === '"' && i + 1 < seg.length) {
    cur += seg[i + 1]!;
    i += 2;
    continue;
   }
   if (ch === quote) quote = "";
   i++;
   continue;
  }
  if (ch === '"' || ch === "'") {
   quote = ch;
   cur += ch;
   i++;
   continue;
  }
  if (/\s/.test(ch)) {
   if (cur) { words.push(cur); cur = ""; }
   i++;
   continue;
  }
  cur += ch;
  i++;
 }
 if (cur) words.push(cur);
 return words;
}

/** A command's base (its leading non-flag words, at most 3) and its flags. Positional arguments are not required. */
export function splitCommand(cmd: string): { base: string; flags: string[] } {
 const { segs } = splitSegments(cmd);
 const words = tokenizeCommandWords(segs.find((x) => STATE_CHANGING.test(x)) ?? segs[0] ?? "");
 const base: string[] = [];
 for (const w of words) { if (w.startsWith("-") || base.length === 3) break; base.push(w); }
 if (base.length === 1 && words[1]?.startsWith("-")) base.push(words[1]);
 return { base: base.join(" "), flags: words.filter((w) => /^--[A-Za-z][\w-]*$/.test(w) && !base.includes(w)) };
}

/** Flow step key -> IR step index, after folding (the same rule `lower` applies). */
export function stepKeys(ir: IR): Map<string, number> {
 const out = new Map<string, number>();
 let n = 0;
 ir.steps.forEach((s, i) => {
  if ((s.mayFail && !s.redGreen || s.enforce === false) && i !== ir.steps.length - 1) return;
  n++;
  out.set(`s${n}-${slug(s.name)}`.slice(0, 40), i);
 });
 return out;
}
