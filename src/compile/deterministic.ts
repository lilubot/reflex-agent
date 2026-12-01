import type { SkillUpgradeDiagnostics } from "../types.ts";
import { stripNonDirectiveHtmlComments, type ParsedDirectives } from "./directives.ts";
import { clip, cmdRe, esc, slug, splitCommand, type IR, type IRBlock, type IRMoment, type IRStep, type Unit, VERB_COMMANDS } from "./ir-types.ts";

const STOPWORDS = new Set([
 "a", "an", "and", "are", "as", "at", "be", "before", "by", "do", "for", "from",
 "how", "if", "in", "into", "is", "it", "its", "of", "on", "or", "only", "that",
 "the", "their", "then", "this", "to", "use", "used", "using", "when", "where",
 "which", "with", "work", "you", "your",
]);

const KNOWN_CLIS = new Set([
 "git", "gh", "npm", "pnpm", "yarn", "bun", "node", "uv", "uvx", "pytest",
 "vitest", "jest", "cargo", "go", "tsc", "ast-grep", "rg", "kubectl", "helm",
 "terraform", "docker", "make", "npx", "pnpx", "bunx", "python", "python3",
]);

const IDEMPOTENT_RE = /\b(?:status|diff|log|view|checks|list|outline|test|typecheck|check|lint|grep|find|vitest|jest|pytest|verify|show)\b/i;
const PROHIBITION_RE = /\b(?:never|do\s+not|don't|forbid|prohibit|must\s+not)\b/i;
const CONDITIONAL_RE = /\b(?:if|when|unless|only\s+if|except\s+when|otherwise|depending\s+on)\b/i;
const DIRECT_PROHIBITION_RE = /^(?:never|do\s+not|don't|must\s+not)\s+(?:run\s+)?(.+?)\s*[.!]?$/i;

function verbMatchesContext(verbCmd: string, text: string, skillContext: string): boolean {
 const re = VERB_COMMANDS[verbCmd];
 if (!re || !re.test(text)) return false;
 if (verbCmd === "gh pr ready" || verbCmd === "gh pr merge") {
  return /\b(?:pr|pull\s+request|merge)\b/i.test(text) && (/\b(?:pr|pull\s+request)\b/i.test(text) || /\b(?:pr|pull\s+request)\b/i.test(skillContext));
 }
 return true;
}

function lineRange(start: number, endMap: Map<number, number>): number[] {
 const end = endMap.get(start) ?? start;
 const out: number[] = [];
 for (let l = start; l <= end; l++) out.push(l);
 return out;
}

/** Extract clean, verbatim command prefix from a raw inline code or shell line. */
function cleanCommandCandidate(raw: string): string | undefined {
 let cmd = raw.trim().replace(/^\$\s+/, "");
 if (!cmd || cmd.startsWith("-") || cmd.startsWith("#")) return undefined;
 // Quote-aware scan so we never split mid-quote and cleanly drop attached <placeholder> tokens (e.g. v<version>)
 let i = 0;
 let cutAt = -1;
 let openQuote = "";
 while (i < cmd.length) {
  while (i < cmd.length && /\s/.test(cmd[i]!)) i++;
  if (i >= cmd.length) break;
  const tokStart = i;
  let quote = "";
  while (i < cmd.length) {
   const ch = cmd[i]!;
   if (quote) {
    if (ch === "\\" && quote === '"' && i + 1 < cmd.length) { i += 2; continue; }
    if (ch === quote) quote = "";
    i++;
   } else if (ch === '"' || ch === "'") {
    quote = ch;
    i++;
   } else if (/\s/.test(ch)) {
    break;
   } else {
    i++;
   }
  }
  if (quote) openQuote = quote;
  const tok = cmd.slice(tokStart, i);
  if (tokStart > 0 && (
   (tok.startsWith("|") && !tok.startsWith("||")) ||
   tok.startsWith(">") ||
   tok === "2>&1" ||
   /<[^>]+>/.test(tok) ||
   /\$[A-Za-z_][A-Za-z0-9_]*/.test(tok) ||
   /\$\{[^}]+\}/.test(tok) ||
   (/^["']/.test(tok) && /\.\.\./.test(tok))
  )) {
   cutAt = tokStart;
   openQuote = "";
   break;
  }
 }
 if (cutAt === -1 && openQuote) return undefined;
 if (cutAt > 0) cmd = cmd.slice(0, cutAt).trim();
 // Drop trailing flag whose argument was just stripped (e.g. `gh pr create --draft --title`, `git commit -q -m`)
 cmd = cmd.replace(/\s+(?:-[mftF]|--(?:title|body|message|msg|file|path|dir|repo|branch))\s*$/, "").trim();
 cmd = cmd.replace(/\s*(?:&&|\|\||;)\s*$/, "").trim();
 // Avoid Node 22 directory trap (`node --test dir/`) by truncating before trailing directory token
 const words = cmd.split(/\s+/);
 if (words[0] === "node" && words.includes("--test")) {
  const dirIdx = words.findIndex((w, idx) => idx > 0 && !w.startsWith("-") && w.endsWith("/"));
  if (dirIdx > 0) cmd = words.slice(0, dirIdx).join(" ");
 }
 if (!cmd) return undefined;
 const first = cmd.split(/\s+/)[0]!;
 if (!KNOWN_CLIS.has(first) && !first.startsWith("./") && !first.startsWith("scripts/")) return undefined;
 // Verify command has at least 1 word and no unexpanded placeholder markers
 if (/[<>]/.test(cmd)) return undefined;
 // Check raw contains cmd verbatim
 return raw.includes(cmd) ? cmd : undefined;
}

function extractInlineCommands(text: string): string[] {
 const out: string[] = [];
 for (const m of text.matchAll(/`([^`]+)`/g)) {
  const cleaned = cleanCommandCandidate(m[1]!);
  if (cleaned && !out.includes(cleaned)) out.push(cleaned);
 }
 return out;
}

function deriveTriggers(name: string, description: string, directives: ParsedDirectives): string[] {
 if (directives.profile.triggers && directives.profile.triggers.length > 0) {
  return directives.profile.triggers.slice(0, 6);
 }
 const candidates: string[] = [];
 const normName = name.toLowerCase().trim();
 if (/^[a-z0-9][a-z0-9 -]*$/.test(normName) && normName.length >= 2) {
  candidates.push(normName);
 }
 for (const part of normName.split(/[-_\s]+/)) {
  if (part.length >= 2 && !STOPWORDS.has(part) && /^[a-z0-9]+$/.test(part) && !candidates.includes(part)) {
   candidates.push(part);
  }
 }
 for (const word of description.toLowerCase().split(/[^a-z0-9-]+/)) {
  if (word.length >= 3 && !STOPWORDS.has(word) && /^[a-z0-9-]+$/.test(word) && !candidates.includes(word)) {
   candidates.push(word);
  }
  if (candidates.length >= 5) break;
 }
 return candidates.slice(0, 6).length > 0 ? candidates.slice(0, 6) : ["skill"];
}

function inferStepName(cmd: string, idx: number, used: Set<string>): string {
 const { base } = splitCommand(cmd);
 let cand = slug(base.split(/\s+/).slice(-2).join("-")) || `step-${idx + 1}`;
 if (used.has(cand)) {
  let n = 2;
  while (used.has(`${cand}-${n}`)) n++;
  cand = `${cand}-${n}`;
 }
 used.add(cand);
 return cand;
}

export interface DeterministicAnalysis {
 ir: IR;
 diagnostics: SkillUpgradeDiagnostics;
 requiredResidual: string[];
 citedSet: Set<number>;
}

function unitMatchesDirective(text: string, ds: { command?: string; tool?: string; path?: string }): boolean {
 const lower = text.toLowerCase();
 if (ds.command) {
  const cmdLower = ds.command.toLowerCase().trim();
  if (cmdLower) {
   const cmdBoundaryRe = new RegExp(`(?:^|[\\s\`"'(/;|&])${esc(cmdLower)}(?=$|[\\s\`"',.;:)/;|&])`);
   if (cmdBoundaryRe.test(lower)) return true;
  }
  const verbRe = VERB_COMMANDS[cmdLower.replace(/\s+/g, " ")];
  return Boolean(verbRe && verbRe.test(text));
 }
 if (ds.tool) {
  const toolTokens = ds.tool
   .replace(/\(\?:/g, "")
   .replace(/[()^$]/g, "")
   .split("|")
   .map((t) => t.trim())
   .filter((t) => /^[a-z0-9_.-]{2,}$/i.test(t));
  if (toolTokens.some((tok) => new RegExp(`\\b${esc(tok)}\\b`, "i").test(text))) return true;
 }
 if (ds.path) {
  const cleanedPath = ds.path
   .replace(/^\^|\$$/g, "")
   .replace(/\\([./\\_-])/g, "$1");
  const chunks = cleanedPath.split(/[*+?()[\]{}|^$]/).map((c) => c.trim()).filter((c) => c.length >= 2);
  if (chunks.some((c) => lower.includes(c.toLowerCase()))) return true;
 }
 return false;
}

export function analyzeSkillDeterministic(
 skill: string,
 name: string,
 description: string,
 units: Unit[],
 directives: ParsedDirectives,
): DeterministicAnalysis {
 const norm = skill.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
 const fm = /^---\n(?:([\s\S]*?)\n)??---(?:\n|$)/.exec(norm);
 const rawBodyChars = norm.slice(fm?.[0].length ?? 0).length;
 const effectiveUnits = stripNonDirectiveHtmlComments(units);

 const steps: IRStep[] = [];
 const blocks: IRBlock[] = [];
 const moments: IRMoment[] = [];
 const residual: string[] = [];
 const requiredResidual: string[] = [];
 const usedStepNames = new Set<string>();
 const unobservableSteps: SkillUpgradeDiagnostics["unobservableSteps"] = [];
 const inlineConditionalRisks: SkillUpgradeDiagnostics["inlineConditionalRisks"] = [];
 const coveredLines = new Set<number>();

 // 1. Add explicit <!-- reflex:step ... --> directives first
 for (let idx = 0; idx < directives.steps.length; idx++) {
  const ds = directives.steps[idx]!;
  const cites = lineRange(ds.line, directives.endLines);
  // Advance anchor across immediately-adjacent stacked directives so all directives in a stack share the same prose block start
  let anchor = directives.endLines.get(ds.line) ?? ds.line;
  for (const u of effectiveUnits) {
   if (u.line <= anchor) continue;
   if (u.line === anchor + 1 && directives.directiveLines.has(u.line)) {
    anchor = directives.endLines.get(u.line) ?? u.line;
    continue;
   }
   break;
  }
  // Claim at most one unclaimed immediately-following prose unit (non-directive, non-ignored, non-heading, non-fence)
  let nextUnit: Unit | undefined;
  let cursor = anchor;
  for (const u of effectiveUnits) {
   if (u.line <= anchor) continue;
   if (u.line > cursor + 2) break;
   if (
    directives.directiveLines.has(u.line) ||
    directives.ignoredLines.has(u.line) ||
    u.text.trimStart().startsWith("#") ||
    /^ {0,3}(?:`{3,}|~{3,})/.test(u.text)
   ) break;
   if (coveredLines.has(u.line)) {
    cursor = u.line;
    continue;
   }
   nextUnit = u;
   break;
  }
  // Never claim an unrelated prose line (different command, CLI command on a tool/path directive, or later stacked directive match)
  if (nextUnit) {
   const matchesSelf = unitMatchesDirective(nextUnit.text, ds);
   const laterInStack = directives.steps.slice(idx + 1).filter((later) => later.line <= anchor);
   const matchesLaterInStack = laterInStack.some((later) => unitMatchesDirective(nextUnit!.text, later));
   const inlineCmds = extractInlineCommands(nextUnit.text);
   const hasVerbCmd = Object.keys(VERB_COMMANDS).some((v) => verbMatchesContext(v, nextUnit!.text, `${name} ${description}`));
   const hasAnyCmd = inlineCmds.length > 0 || hasVerbCmd;
   if ((!ds.command && hasAnyCmd) || (!matchesSelf && (matchesLaterInStack || hasAnyCmd || (ds.body && (Boolean(ds.command) || laterInStack.length > 0))))) {
    nextUnit = undefined;
   }
  }
  if (nextUnit) cites.push(nextUnit.line);
  const bodyText = ds.body ?? nextUnit?.text.replace(/^\s*(?:\d+\.|[-*])\s+/, "").trim() ?? `Run ${ds.command ?? ds.tool ?? ds.name}.`;
  const cmd = ds.command ?? (ds.tool || ds.path ? "" : ds.name);
  const idempotent = ds.idempotent ?? IDEMPOTENT_RE.test(ds.command ?? ds.tool ?? ds.name);
  usedStepNames.add(ds.name);
  const step: IRStep = {
   name: ds.name,
   command: cmd,
   ...(ds.tool ? { tool: ds.tool } : {}),
   ...(ds.path ? { path: ds.path } : {}),
   ...(ds.success ? { success: ds.success } : {}),
   ...(ds.fail ? { fail: ds.fail } : {}),
   ...(ds.requires ? { requires: ds.requires } : {}),
   idempotent,
   ...(ds.mayFail !== undefined ? { mayFail: ds.mayFail } : {}),
   ...(ds.redGreen !== undefined ? { redGreen: ds.redGreen } : {}),
   ...(ds.readOnly !== undefined ? { readOnly: ds.readOnly } : {}),
   ...(ds.readOnly && ds.command ? { source: ds.command } : {}),
   body: clip(bodyText, 380),
   cites,
  };
  steps.push(step);
  cites.forEach((c) => coveredLines.add(c));
 }

 // 2. Add explicit <!-- reflex:guard ... --> directives
 for (const dg of directives.guards) {
  const cites = lineRange(dg.line, directives.endLines);
  blocks.push({
   command: dg.command ?? (dg.tool || dg.path ? "" : "bash"),
   ...(dg.tool ? { tool: dg.tool } : {}),
   ...(dg.path ? { path: dg.path } : {}),
   ...(dg.unless ? { unless: dg.unless } : {}),
   ...(dg.when ? { when: dg.when } : {}),
   action: dg.action,
   body: clip(dg.body, 380),
   cites,
  });
  cites.forEach((c) => coveredLines.add(c));
 }

 // 3. Scan skill lines outside directives & ignored lines
 let section = "body";
 let fence: { char: string; length: number; lang: string } | undefined;
 let totalProceduralSteps = directives.steps.length;
 let observableProceduralSteps = directives.steps.length;

 for (const u of effectiveUnits) {
  const trimmed = u.text.trim();
  if (!fence) {
   const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(u.text);
   if (open && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
    fence = { char: open[1]![0]!, length: open[1]!.length, lang: open[2]!.trim().toLowerCase() };
    continue;
   }
  } else {
   const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(u.text);
   if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
    fence = undefined;
    continue;
   }
   if (directives.ignoredLines.has(u.line) || directives.directiveLines.has(u.line)) continue;
   if ((fence.lang === "" || fence.lang === "sh" || fence.lang === "bash" || fence.lang === "shell") && steps.length < 12) {
    const lineNoComment = trimmed.replace(/\s+#.*$/, "").trim();
    const cleaned = cleanCommandCandidate(lineNoComment);
    if (cleaned && !steps.some((s) => s.command === cleaned && s.cites.includes(u.line))) {
     totalProceduralSteps++;
     observableProceduralSteps++;
     steps.push({
      name: inferStepName(cleaned, steps.length, usedStepNames),
      command: cleaned,
      idempotent: IDEMPOTENT_RE.test(cleaned),
      body: clip(`Run \`${cleaned}\`.`, 380),
      cites: [u.line],
     });
     coveredLines.add(u.line);
    }
   }
   continue;
  }

  if (directives.directiveLines.has(u.line)) continue;
  if (directives.ignoredLines.has(u.line)) {
   requiredResidual.push(trimmed.replace(/^[-*]\s+/, ""));
   continue;
  }
  if (/^<!--\s*reflex:/i.test(trimmed)) continue;

  const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
  if (heading) {
   const h = heading[1]!.toLowerCase();
   if (h.includes("guardrail") || h.includes("invariant") || h.includes("rule") || h.includes("limit")) section = "guardrails";
   else if (h.includes("output") || h.includes("deliverable") || h.includes("report")) section = "output";
   else if (h.includes("reference")) section = "references";
   else section = "body";
   continue;
  }

  const isNumbered = /^\d+\.\s+/.test(trimmed);
  const isProhibition = PROHIBITION_RE.test(trimmed);

  // Extract prohibitions -> blocks
  const prohibPos = isProhibition ? trimmed.search(PROHIBITION_RE) : -1;
  const positivePrefix = prohibPos > 0 ? trimmed.slice(0, prohibPos) : (isProhibition ? "" : trimmed);
  let compiledProhibition = false;
  if (isProhibition && (positivePrefix.replace(/^[-*]\s*|\d+\.\s*/, "").trim() === "" || /[.!?]\s+$/.test(positivePrefix))) {
   const direct = DIRECT_PROHIBITION_RE.exec(trimmed.slice(prohibPos))?.[1];
   const quoted = direct && /^`([^`]+)`(?:\s+unless\s+`([^`]+)`(?:\s+is passed)?)?$/.exec(direct);
   const literal = quoted ? quoted[1]! : direct;
   const unless = quoted ? quoted[2] : undefined;
   // Never truncate a prohibition to a broader prefix, or hunt for a command mentioned in its explanation.
   const cmd = literal && cleanCommandCandidate(literal) === literal &&
    (quoted || /^(?:git|npm|pnpm|bun|yarn|node|cargo|go)\s+[\w-]+(?:\s+--?[\w.=-]+)*$/.test(literal) ||
     /^gh\s+(?:pr|issue|repo|run|release)\s+[\w-]+(?:\s+--?[\w.=-]+)*$/.test(literal) ||
     /^[\w./-]+(?:\s+--?[\w.=-]+)*$/.test(literal)) ? literal : undefined;
   const verb = direct && /^(?:merge|mark ready)$/.test(direct.toLowerCase())
    ? Object.keys(VERB_COMMANDS).find((v) => verbMatchesContext(v, direct, `${name} ${description}`)) : undefined;
   const command = cmd || verb;
   if (command && (!unless || /^--?[\w.=-]+$/.test(unless) || unless.startsWith(`${command} `))) {
    if (!blocks.some((b) => b.command === command && b.unless === unless && !b.when)) {
     blocks.push({ command, ...(unless ? { unless } : {}), body: clip(trimmed.replace(/^[-*]\s+|\d+\.\s+/, ""), 380), cites: [u.line] });
    }
    compiledProhibition = positivePrefix.replace(/^[-*]\s*|\d+\.\s*/, "").trim() === "";
   }
  }

  // Extract moments ("if <output> ... then ...")
  const momentMatch = /\bif\b[^`]*`([^`]+)`[^.]*(?:\bthen\b|,)\s+(.+)$/i.exec(trimmed);
  if (momentMatch && !cleanCommandCandidate(momentMatch[1]!) && momentMatch[1]!.length >= 2 && momentMatch[1]!.length <= 60) {
   moments.push({
    output: momentMatch[1]!,
    body: clip(momentMatch[2]!.trim(), 380),
    cites: [u.line],
   });
   coveredLines.add(u.line);
  }

  // Extract procedural steps (skip Guardrails / Output / References headings, and skip lines already covered by reflex:step)
  const prefixCmds = positivePrefix ? extractInlineCommands(positivePrefix).filter((c) => isNumbered || c.split(/\s+/).length >= 2) : [];
  if (!coveredLines.has(u.line) && section === "body" && (isNumbered || prefixCmds.length > 0)) {
   const stepText = (positivePrefix || trimmed).replace(/^\d+\.\s+|^[-*]\s+/, "").trim();
   const conditional = isNumbered && CONDITIONAL_RE.test(stepText.replace(/`[^`]*`/g, ""));
   let addedForLine = false;
   if (isNumbered) totalProceduralSteps++;

   if (conditional) {
    requiredResidual.push(trimmed);
   } else if (prefixCmds.length > 0 && steps.length < 12) {
    for (const cmd of prefixCmds) {
     if (steps.length >= 12) break;
     const redGreenHint = /\b(?:reproduce|must\s+fail|observe\s+(?:it\s+)?fail|red\s+phase|failing\s+baseline|confirm\s+(?:a\s+)?fail(?:ing|ure))\b/i.test(stepText);
     const reqMatch = /\bstarting\s+`([^`]+)`/i.exec(stepText);
     const requires = reqMatch && trimmed.includes(reqMatch[1]!) ? reqMatch[1]! : undefined;
     const mayFail = redGreenHint;
     const redGreen = redGreenHint && Boolean(directives.profile.bricks?.includes("tdd-rail"));
     steps.push({
      name: inferStepName(cmd, steps.length, usedStepNames),
      command: cmd,
      ...(requires ? { requires } : {}),
      idempotent: IDEMPOTENT_RE.test(cmd),
      ...(mayFail ? { mayFail } : {}),
      ...(redGreen ? { redGreen } : {}),
      body: clip(stepText, 380),
      cites: [u.line],
     });
     coveredLines.add(u.line);
     addedForLine = true;
    }
   } else if (isNumbered && positivePrefix && steps.length < 12) {
    // Check VERB_COMMANDS (e.g. "Commit focused changes and push the branch.")
    for (const verbCmd of Object.keys(VERB_COMMANDS)) {
     if (steps.length >= 12) break;
     if (verbMatchesContext(verbCmd, positivePrefix, `${name} ${description}`)) {
      const reqMatch = /\bstarting\s+`([^`]+)`/i.exec(stepText);
      const requires = reqMatch && trimmed.includes(reqMatch[1]!) ? reqMatch[1]! : undefined;
      steps.push({
       name: inferStepName(verbCmd, steps.length, usedStepNames),
       command: verbCmd,
       ...(requires ? { requires } : {}),
       idempotent: false,
       body: clip(stepText, 380),
       cites: [u.line],
      });
      coveredLines.add(u.line);
      addedForLine = true;
     }
    }
   }

   if (isNumbered) {
    if (addedForLine) observableProceduralSteps++;
    else {
     unobservableSteps.push({
      line: u.line,
      text: trimmed,
      reason: conditional
       ? "numbered step is conditional and cannot be enforced as a mandatory command"
       : "numbered step has no observable command or <!-- reflex:step --> directive",
     });
    }
   }
  }

  if (compiledProhibition) coveredLines.add(u.line);

  // Flag inline conditional risks on prose lines not backed by directives/moments/blocks
  if (!coveredLines.has(u.line) && CONDITIONAL_RE.test(trimmed)) {
   inlineConditionalRisks.push({
    line: u.line,
    text: trimmed,
    reason: "prose conditional is not enforced by a <!-- reflex:guard -->, <!-- reflex:rule -->, or moment",
   });
  }

  if (isProhibition && !compiledProhibition) {
   requiredResidual.push(trimmed.replace(/^[-*]\s+/, ""));
  } else if (!coveredLines.has(u.line)) {
   const cleanResidual = trimmed.replace(/^[-*]\s+/, "");
   if (cleanResidual.length > 0 && residual.length < 16) residual.push(clip(cleanResidual, 200));
  }
 }

 // Explicit steps claim prose first, but their directive lines anchor the emitted order.
 steps.sort((a, b) => a.cites[0]! - b.cites[0]!);

 // Prune auto-extracted unconditional blocks that directly collide with an emitted step's command
 const explicitGuardLines = new Set(directives.guards.map((g) => g.line));
 const normalizeCommand = (cmd: string) => cmd.trim().toLowerCase().replace(/\s+/g, " ");
 const safeBlocks = blocks.filter((b) => {
  if (b.cites.some((c) => explicitGuardLines.has(c))) return true;
  if (b.unless || b.when) return true;
  const blocked = normalizeCommand(b.command);
  const collides = steps.some((s) => {
   const command = normalizeCommand(s.command);
   return command === blocked || command.startsWith(`${blocked} `);
  });
  if (collides) for (const line of b.cites) {
   const source = effectiveUnits.find((u) => u.line === line);
   if (source) requiredResidual.push(source.text.trim().replace(/^[-*]\s+/, ""));
  }
  return !collides;
 });
 blocks.length = 0;
 blocks.push(...safeBlocks);

 // Ensure `done` cites at least one valid unit line if units exist
 const proseUnits = effectiveUnits.filter((u) => !directives.directiveLines.has(u.line) && !directives.ignoredLines.has(u.line));
 const doneUnit = proseUnits.find((u) => /output|report|done|summary/i.test(u.text))
  ?? proseUnits.at(-1);
 const doneCites = doneUnit ? [doneUnit.line] : [];
 const doneBody = steps.length > 0
  ? clip(`Complete ${name}: report results and verification notes.`, 380)
  : clip(description || `Follow ${name} guidance and report verification results.`, 380);

 const ir: IR = {
  trigger: deriveTriggers(name, description, directives),
  steps,
  done: { body: doneBody, cites: doneCites },
  blocks,
  moments,
  residual: [...new Set([...requiredResidual, ...residual])],
  ...(directives.hasProfile ? { profile: directives.profile } : {}),
  ...(directives.rules.length > 0 ? { directiveRules: directives.rules } : {}),
 };

 const citedSet = new Set<number>();
 for (const s of ir.steps) s.cites.forEach((c) => citedSet.add(c));
 ir.done.cites.forEach((c) => citedSet.add(c));
 for (const b of ir.blocks) b.cites.forEach((c) => citedSet.add(c));
 for (const m of ir.moments) m.cites.forEach((c) => citedSet.add(c));
 for (const r of directives.rules) lineRange(r.line, directives.endLines).forEach((c) => citedSet.add(c));

 const effectiveTotalSteps = totalProceduralSteps > 0 ? totalProceduralSteps : steps.length;
 const effectiveObservableSteps = totalProceduralSteps > 0 ? observableProceduralSteps : steps.length;
 const coveragePct = effectiveTotalSteps > 0
  ? Math.round((effectiveObservableSteps / effectiveTotalSteps) * 100)
  : (ir.blocks.length + ir.moments.length + (ir.directiveRules?.length ?? 0) > 0 ? 100 : 0);
 const lineCoveragePct = units.length > 0 ? Math.round((citedSet.size / units.length) * 100) : 0;
 const residualRatio = units.length > 0 ? Number((ir.residual.length / units.length).toFixed(3)) : 0;
 const originalTokensEst = Math.max(1, Math.ceil(rawBodyChars / 4));

 const recommendations: string[] = [];
 if (!directives.hasProfile) {
  recommendations.push("Add a `<!-- reflex:profile posture: shadow-guided ... -->` block to control lowering posture, freshness, and subagent policy.");
 }
 if (unobservableSteps.length > 0) {
  recommendations.push(`Upgrade ${unobservableSteps.length} unobservable step(s) with literal verification commands or \`<!-- reflex:step ... -->\` directives.`);
 }
 if (inlineConditionalRisks.length > 0) {
  recommendations.push(`Convert ${inlineConditionalRisks.length} inline conditional prose line(s) into \`<!-- reflex:guard ... -->\` or \`<!-- reflex:rule ... -->\` directives.`);
 }
 if (residualRatio > 0.6 && units.length >= 4) {
  recommendations.push("Trim residual prose or move reference details into `references/` to keep the thin pointer `SKILL.md` concise.");
 }
 // Verify cmdRe(trigger) compiles cleanly
 for (const t of ir.trigger) void cmdRe(t);

 const diagnostics: SkillUpgradeDiagnostics = {
  coveragePct,
  lineCoveragePct,
  observableStepCount: effectiveObservableSteps,
  totalStepCount: effectiveTotalSteps,
  unobservableSteps,
  inlineConditionalRisks,
  residualRatio,
  originalTokensEst,
  pointerTokensEst: originalTokensEst, // refined after lower() emits thin pointer
  tokenSavingsEstPct: 0,
  directivesHonored: directives.honored,
  recommendations,
 };

 return { ir, diagnostics, citedSet, requiredResidual };
}
