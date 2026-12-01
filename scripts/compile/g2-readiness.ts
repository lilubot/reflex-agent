// Read-only G2 evidence preparation, NOT the G1-gated compiler or a gate authority.
// Input: {schema:1, weekDefinition:"168-continuous-hours", candidates:[five records], shadow: SI-1 input}.
// Candidate: {skill, source:{member,sha256}, artifacts:[{kind:"flow"|"rule",member,emittedSha256,sourceLines}]}.
// Empty artifacts records a failed compilation, never removes it from the denominator. Exactly one flow per successful skill.
// sourceLines maps every step (or "rule") to an inclusive, one-based source line pair. This checks bounds, not semantic fidelity.
// Source and emitted hashes are TRUSTED pre-frozen receipts, not self-authenticating proof of origin, approval or no hand edits.
// All bytes are read under shadow.evidenceRoot; raw-byte hashes preserve CRLF. The evidence tree must be quiescent, as for SI-1.
// This helper supports only an explicitly chosen continuous 168-hour protocol. Other week definitions need owner preregistration.
// It never compiles, renders, publishes, activates, launches hosts/models, starts a clock, or passes G1/G2/G3.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { checkFlowInventory, inspectFlow } from "../../src/core/flow";
import { machinePathProblem, parseReflex } from "../../src/core/parse";
import { compiledProvenance } from "../../src/loop/dashboard";
import { scrub } from "../../src/loop/scrub";
import type { Flow, Reflex } from "../../src/types";
import { analyzeShadowWindow, type ShadowAnalysis } from "../shadow-analyzer";
import { THIN_POINTER_FRONTMATTER } from "./ir-types";

type RecordValue = Record<string, unknown>;
export interface G2Readiness {
 status: ShadowAnalysis["status"];
 gatePassed: false;
 evidenceBasis: "trusted-compile-records-and-distilled-coverage";
 validWithoutEdits: number;
 candidates: { skill: string | null; problems: string[] }[];
 defects: { code: string }[];
 shadow: ShadowAnalysis;
 // These need real external evidence and owner decisions; a synthetic clean input cannot discharge them.
 externalGates: readonly string[];
}
const SHA = /^[0-9a-f]{64}$/;
const WEEK = 168 * 60 * 60 * 1000;
const CAP = 256 * 1024;
const record = (x: unknown): x is RecordValue => typeof x === "object" && x !== null && !Array.isArray(x);

/** Bounded reads, no linked components or special files; never return private paths in diagnostics. */
function readMember(root: string, member: unknown): Buffer | undefined {
 if (typeof member !== "string" || !member || isAbsolute(member) || win32.isAbsolute(member) || member.includes(":")) return undefined;
 let fd: number | undefined;
 try {
  const base = realpathSync(root);
  const path = resolve(base, member);
  const rel = relative(base, path);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  let part = base;
  for (const name of rel.split(sep)) {
   part = resolve(part, name);
   if (lstatSync(part).isSymbolicLink()) return undefined;
  }
  const st = lstatSync(path);
  if (!st.isFile() || st.size > CAP) return undefined;
  fd = openSync(path, "r");
  const opened = fstatSync(fd);
  if (!opened.isFile() || opened.size > CAP || opened.dev !== st.dev || opened.ino !== st.ino) return undefined;
  const bytes = readFileSync(fd);
  return bytes.length <= CAP ? bytes : undefined;
 } catch {
  return undefined;
 } finally {
  if (fd !== undefined) closeSync(fd);
 }
}

function lineMapValid(value: unknown, names: string[], count: number): boolean {
 if (!record(value) || Object.keys(value).length !== names.length) return false;
 return names.every((name) => {
  const pair = value[name];
  return Array.isArray(pair) && pair.length === 2 && Number.isSafeInteger(pair[0]) && Number.isSafeInteger(pair[1])
   && pair[0] >= 1 && pair[0] <= pair[1] && pair[1] <= count;
 });
}

export function checkG2Readiness(input: unknown): G2Readiness {
 const data = record(input) ? input : {};
 const shadowInput = record(data.shadow) ? data.shadow : {};
 const shadow = analyzeShadowWindow(data.shadow);
 const result: G2Readiness = {
  status: "INCOMPLETE", gatePassed: false, evidenceBasis: "trusted-compile-records-and-distilled-coverage",
  validWithoutEdits: 0, candidates: [], defects: [], shadow,
  externalGates: ["real-skill-G1", "owner-approved-five-skills-and-preregistration", "compiler-and-native-final-pin-acceptance",
   "authentic-compile-and-week-receipts", "source-fidelity-and-activation-review", "G2-owner-decision", "G3-per-flow-authorization-and-rollback"],
 };
 const defect = (code: string): void => { result.defects.push({ code }); };
 if (data.schema !== 1 && data.schema !== 2) defect("schema-invalid");
 const isV2 = data.schema === 2;
 const pre = record(shadowInput.prereg) ? shadowInput.prereg : {};
 const window = record(pre.window) ? pre.window : {};
 if (data.weekDefinition !== "168-continuous-hours" || typeof window.minMs !== "number" || !Number.isFinite(window.minMs) || window.minMs < WEEK) defect("week-not-frozen");
 const root = typeof shadowInput.evidenceRoot === "string" ? shadowInput.evidenceRoot : "";
 const candidates: unknown[] = Array.isArray(data.candidates) ? data.candidates : [];
 if (candidates.length !== 5) defect("candidate-count");
 // Bound malformed input work; a valid cohort is always exactly five, not a caller-selected denominator.
 const skills = new Set<string>();
 const sources = new Set<string>();
 const members = new Set<string>();
 const compiled: { flow: string; member: string; sha256: string }[] = [];
 for (const raw of candidates.slice(0, 5)) {
  const c = record(raw) ? raw : {};
  const skill = typeof c.skill === "string" ? c.skill : null;
  const problems: string[] = [];
  result.candidates.push({ skill, problems });
  if (skill === null || !/^[A-Za-z0-9._-]+$/.test(skill)) problems.push("skill-invalid");
  else if (skills.has(skill)) defect("skill-duplicate");
  else skills.add(skill);
  const source = record(c.source) ? c.source : {};
  const sourceHash = typeof source.sha256 === "string" && SHA.test(source.sha256) ? source.sha256 : null;
  if (sourceHash === null) problems.push("source-pin-invalid");
  else if (sources.has(sourceHash)) defect("source-duplicate");
  else sources.add(sourceHash);
  const sourceBytes = root ? readMember(root, source.member) : undefined;
  if (!sourceBytes) problems.push("source-unreadable");
  else if (createHash("sha256").update(sourceBytes).digest("hex") !== sourceHash) problems.push("source-hash-mismatch");
  if (problems.length > 0) defect("source-unverified");
  const sourceText = sourceBytes?.toString("utf8") ?? "";
  const lineCount = sourceText.replace(/\r\n/g, "\n").split("\n").length - (sourceText.endsWith("\n") ? 1 : 0);
  const artifacts: unknown[] = Array.isArray(c.artifacts) ? c.artifacts : [];
  if (!Array.isArray(c.artifacts) || artifacts.length > 64) problems.push("artifacts-invalid");
  let flowCount = 0;
  let pointerCount = 0;
  let enrollment: { flow: string; member: string; sha256: string } | undefined;
  const candidateFlows: Flow[] = [];
  const candidateRules: Reflex[] = [];
  const flowEnrollments: { flow: string; member: string; sha256: string }[] = [];
  for (const rawArtifact of artifacts.slice(0, 64)) {
   const a = record(rawArtifact) ? rawArtifact : {};
   const member = typeof a.member === "string" ? a.member : "";
   const validKind = a.kind === "flow" || a.kind === "rule" || (isV2 && a.kind === "pointer");
   if (!member.endsWith(".md") || !validKind) problems.push("artifact-invalid");
   // Resolve aliases before checking uniqueness; two paths must not claim one artifact twice.
   const identity = resolve(root, member);
   if (members.has(identity)) defect("artifact-duplicate");
   members.add(identity);
   const bytes = root ? readMember(root, member) : undefined;
   if (!bytes) { problems.push("artifact-unreadable"); continue; }
   const hash = createHash("sha256").update(bytes).digest("hex");
   if (a.emittedSha256 !== hash) problems.push("artifact-hash-mismatch");
   const text = bytes.toString("utf8");
   const provenance = compiledProvenance(text);
   if (!provenance || provenance.skill !== skill || provenance.sha256 !== sourceHash) problems.push("provenance-mismatch");
   else if (isV2 && (provenance.bodyTokens === undefined || provenance.bodyTokens < 1)) problems.push("provenance-body-tokens-invalid");
   if (machinePathProblem(text)) problems.push("machine-path");
   if (scrub(text) !== text) problems.push("secret");
   if (a.kind === "flow") {
    flowCount++;
    const parsed = inspectFlow(text, member, "pack", isV2);
    if ("message" in parsed) problems.push("flow-invalid");
    else {
     if (!isV2 && parsed.check.errors.length > 0) problems.push("flow-check-errors");
     if (parsed.flow.state !== "shadow") problems.push("artifact-not-shadow");
     if (!lineMapValid(a.sourceLines, parsed.flow.steps.map((s) => s.name), lineCount)) problems.push("source-lines-invalid");
     candidateFlows.push(parsed.flow);
    }
    const rec = { flow: `pack/${basename(member, ".md")}`, member, sha256: hash };
    enrollment = rec;
    flowEnrollments.push(rec);
   } else if (a.kind === "rule") {
    const parsed = parseReflex(text, member, "pack");
    if ("message" in parsed) problems.push("rule-invalid");
    else {
     if (parsed.state !== "shadow") problems.push("artifact-not-shadow");
     if (!isV2 && parsed.do !== "inject") problems.push("rule-not-inject");
     if (parsed.body.length > 400) problems.push("rule-body-too-long");
     candidateRules.push(parsed);
    }
    if (!lineMapValid(a.sourceLines, ["rule"], lineCount)) problems.push("source-lines-invalid");
   } else if (isV2 && a.kind === "pointer") {
    pointerCount++;
    if (pointerCount > 1) problems.push("duplicate-pointer");
    const normPtr = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const fm = THIN_POINTER_FRONTMATTER.exec(normPtr);
    if (!fm || !/^name:\s*\S/m.test(fm[1]!) || !/^description:\s*\S/m.test(fm[1]!)) problems.push("pointer-invalid");
    const ptrBody = normPtr.slice(fm?.[0].length ?? 0);
    const budget = typeof c.pointerBudgetChars === "number" && Number.isSafeInteger(c.pointerBudgetChars) && c.pointerBudgetChars >= 1
     ? c.pointerBudgetChars
     : 1200;
    if (ptrBody.length > budget) problems.push("pointer-budget-exceeded");
    if (a.sourceLines !== undefined && !lineMapValid(a.sourceLines, ["pointer"], lineCount)) problems.push("source-lines-invalid");
   }
  }
  if (isV2) {
   if (flowCount < 1) problems.push("flow-required");
   if (candidateFlows.length > 0) {
    const inv = checkFlowInventory(candidateFlows);
    if ([...inv.values()].some((chk) => chk.errors.length > 0)) problems.push("flow-check-errors");
   }
   const flowByKey = new Map(candidateFlows.map((f) => [`${f.scope}/${f.id}`, f]));
   for (const r of candidateRules) {
    for (const w of r.when) {
     if (w.kind !== "flow") continue;
     const target = flowByKey.get(`${w.scope}/${w.id}`);
     if (!target || (w.step !== undefined && !target.steps.some((s) => s.name === w.step))) {
      problems.push("flow-ref-missing");
     }
    }
   }
   if (problems.length === 0 && flowEnrollments.length > 0) {
    result.validWithoutEdits++;
    compiled.push(...flowEnrollments);
   }
  } else {
   if (flowCount !== 1) problems.push("one-flow-required");
   if (problems.length === 0 && enrollment) {
    result.validWithoutEdits++;
    compiled.push(enrollment);
   }
  }
 }
 if (result.validWithoutEdits < 3) defect("compilation-threshold");
 const enrolled: unknown[] = Array.isArray(pre.flows) ? pre.flows : [];
 if (enrolled.length !== compiled.length || compiled.some((c) => !enrolled.some((e) => record(e)
  && e.flow === c.flow && e.member === c.member && e.sha256 === c.sha256))) defect("shadow-cohort-mismatch");
 result.status = shadow.status === "NOT_CLEAN" ? "NOT_CLEAN"
  : result.defects.length > 0 ? "INCOMPLETE" : shadow.status;
 return result;
}
