import { canonicalJSON, hostProfile } from "../core/hosts.ts";
// /reflex subcommands share explicit session state and adapter operations.

import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionState } from "./state.ts";
import { checkFlow, checkFlowInventory, flowReport, inspectFlow, sha256 } from "../core/index.ts";
import { readBounded } from "../core/load.ts";
import { judgeUnavailable } from "../runtime/index.ts";
import {
	applyGlobal,
	applyProposal,
	brief,
	clusters,
	atomicHomeWrite,
	deletedLines,
	evidenceRows,
	globalProposals,
	outcomesByHash,
	readPool,
	reportTable,
	sinceLines,
	summarize,
	trustHashes,
	verdictRow,
} from "../loop/index.ts";
import {
	compiledFires,
	compiledProvenance,
	compiledReportLines,
	estimateReportLines,
	flowReportLines,
	flowStats,
	flowTokenEstimate,
	traceBlock,
	traceLinks,
	type Provenance,
	type TraceLink,
} from "../loop/dashboard.ts";
import type {
	Application,
	LogRow,
	Proposal,
} from "../types.ts";

/** Session data is shared directly; operations retain their host-specific behavior. */
export interface CommandHost {
	state: SessionState;
	ready(): boolean;
	flowSummary(): string[];
	// state writes
	/** pause/resume; also drops any prepared inject, which must never replay across the flip */
	setPaused(value: boolean): boolean;
	// adapter operations
	reloadReflexes(): void;
	computeProposals(): Proposal[];
	runLearning(): { applications: Application[]; pending: Proposal[] };
	append(row: LogRow): void;
	distillPath(): string;
	isHarnessProposal(proposal: Proposal): boolean;
	sendUserMessage(text: string): void;
}

/** Selection label shared by /reflex global and /reflex review. */
const label = (p: Proposal, i: number): string => {
	const id = p.kind === "create" ? basename(p.path) : p.reflex.id;
	// creates disclose the full candidate body and its destination at selection time
	return p.kind === "create"
		? `${i + 1}. create ${basename(p.path)} (${dirname(p.path)}): ${p.reason}\n${p.content}`
		: `${i + 1}. ${p.kind} ${id}: ${p.reason}`;
};

// Session-scoped handlers run only after the dispatcher's gate, so project/log
// are defined at that point; the non-null assertions mirror the inline narrowing.
const runHelp = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	ctx.ui.notify(
		"reflex: /reflex [status] | report | check [flow] | learn | review | distill [harness] | global | trust | pause | resume",
		"info",
	);
};

const runPause = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	const persisted = host.setPaused(true);
	ctx.ui.notify(persisted ? "reflex paused (logging continues)" : "reflex paused live; pause was not persisted (logging continues)", persisted ? "info" : "warning");
};

const runResume = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	const persisted = host.setPaused(false);
	ctx.ui.notify(persisted ? "reflex resumed" : "reflex resume failed; still paused (not persisted)", persisted ? "info" : "warning");
};

const runTrust = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	const hashes = [...host.state.untrusted, ...host.state.untrustedFlows, ...host.state.untrustedProfiles].map((r) => r.hash);
	if (hashes.length === 0) {
		ctx.ui.notify("reflex: nothing untrusted", "info");
		return;
	}
	const count = hashes.length; // capture before reload clears the lists
	trustHashes(host.state.home, hashes);
	host.reloadReflexes();
	ctx.ui.notify(`reflex: trusted ${count} file(s), ${host.state.reflexes.length} loaded`, "info");
};

const runCheck = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	// The loader already applies trust and applicability gates to the whole inventory.
	host.reloadReflexes();
	const want = cmd.slice(5).trim();
	const matches = (path: string) => !want || basename(path).replace(/\.md$/i, "") === want;
	const reports = checkFlowInventory(host.state.flows);
	const lines = host.state.flows.filter(f => matches(f.path)).flatMap(flow =>
		flowReport(flow.path, { flow, check: reports.get(`${flow.scope}/${flow.id}`)! }),
	);
	for (const error of host.state.errors) {
		if (!error.message.startsWith("flow:") || !matches(error.path)) continue;
		const source = readBounded(error.path).content?.toString("utf8");
		const parsed = source === undefined ? undefined : inspectFlow(source, error.path, "user", true);
		// Keep the full legacy per-file findings. Stack errors need the trusted inventory's
		// resolved identities, so retain the loader's report rather than guessing a scope.
		if (parsed && !("message" in parsed) && parsed.flow.start.event !== "parent" && !parsed.flow.steps.some(step => step.run)) {
			lines.push(...flowReport(error.path, { flow: parsed.flow, check: checkFlow(parsed.flow) }));
		} else lines.push(`${error.path}: invalid — ${error.message}`);
	}
	ctx.ui.notify(
		lines.length > 0 ? `reflex check:\n${lines.join("\n")}` : `reflex check: no flow${want ? ` named ${want}` : "s"}`,
		"info",
	);
};

const runDistill = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	// the live agent is the model: it gets the evidence and the answer contract; the
	// runtime validates whatever comes back before review can publish it (shadow only)
	const pooled = cmd === "distill harness";
	const pool = pooled ? readPool(host.state.home) : undefined;
	if (pool?.errors.length) {
		ctx.ui.notify(`reflex distill harness: incomplete pool — ${pool.errors.join("; ")}`, "warning");
		return;
	}
	const list = clusters(pool?.rows ?? host.state.log!.read(), {
		root: pooled ? undefined : host.state.project!.root,
		existing: pooled ? host.state.reflexes.filter((r) => r.scope !== "project") : host.state.reflexes,
	});
	if (list.length === 0) {
		ctx.ui.notify("reflex distill: no uncovered recurring failures", "info");
		return;
	}
	const answerPath = pooled ? join(host.state.home, "distill", "_harness.json") : host.distillPath();
	mkdirSync(dirname(answerPath), { recursive: true });
	const text = brief(list, answerPath, pooled);
	try {
		host.sendUserMessage(text);
		ctx.ui.notify(`reflex distill: sent ${list.length} cluster(s); the answer lands in ${answerPath} — then /reflex review`, "info");
	} catch {
		ctx.ui.notify(`reflex distill: could not send the request; brief follows\n${text}`, "warning");
	}
};

const runGlobal = async (host: CommandHost, ctx: ExtensionContext, cmd: string): Promise<void> => {
	// packs act in every project: publication is always an explicit selection, never autonomy
	const proposals = globalProposals({ home: host.state.home, config: host.state.config, existing: host.state.reflexes });
	if (proposals.length === 0) {
		ctx.ui.notify("reflex global: no rule has beaten its holdout in 2+ projects", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify(`reflex global proposals (apply needs a UI):\n${proposals.map(label).join("\n")}`, "info");
		return;
	}
	let left = proposals;
	while (left.length > 0) {
		const labels = left.map(label);
		const choice = await ctx.ui.select("reflex global — publish one as a pack rule", [...labels, "done"]);
		const p = choice && choice !== "done" ? left[labels.indexOf(choice)] : undefined;
		if (!p) break;
		const outcome = applyGlobal(p, host.state.home);
		ctx.ui.notify(
			outcome.status === "applied" ? `reflex: published ${basename(p.path)}` : `reflex: ${outcome.status} ${basename(p.path)}: ${outcome.reason}`,
			outcome.status === "applied" ? "info" : "warning",
		);
		left = left.filter((q) => q !== p);
	}
	host.reloadReflexes();
};

const runLearn = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	const { applications, pending: pend } = host.runLearning();
	const lines = [
		...applications.map((a) => {
			const id = a.proposal.kind === "create" ? basename(a.proposal.path) : a.proposal.reflex.id;
			if (a.outcome.status === "applied") {
				const note = a.approved ? "" : ` — written but not trusted, run /reflex trust${a.trustError ? `: ${a.trustError}` : ""}`;
				return `applied ${a.proposal.kind}: ${a.proposal.reason}${note}`;
			}
			return `${a.outcome.status} ${a.proposal.kind} ${id}: ${a.outcome.reason}`;
		}),
		...pend.map((p) => `pending ${p.kind}: ${p.reason}`),
	];
	ctx.ui.notify(
		lines.length > 0 ? `reflex learn:\n${lines.join("\n")}` : "reflex learn: nothing to do",
		"info",
	);
};

const runReview = async (host: CommandHost, ctx: ExtensionContext, cmd: string): Promise<void> => {
	let proposals = host.computeProposals();
	ctx.ui.notify(host.state.harnessStats.join("\n"), "info");
	if (host.state.distillProblems.length > 0) {
		ctx.ui.notify(`reflex distill answer — rejected entries:\n${host.state.distillProblems.join("\n")}`, "warning");
	}
	if (proposals.length === 0) {
		ctx.ui.notify("reflex review: no proposals", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify(`reflex proposals:\n${proposals.map(label).join("\n")}`, "info");
		return;
	}
	for (; ;) {
		const labels = proposals.map(label);
		const choice = await ctx.ui.select("reflex review — apply one", [...labels, "done"]);
		if (!choice || choice === "done") break;
		const p = proposals[labels.indexOf(choice)];
		if (!p) break;
		const harness = host.isHarnessProposal(p);
		const outcome = applyProposal(p, { root: host.state.project!.root, learnedDir: host.state.learnedAt || undefined, harnessDir: host.state.harnessAt });
		let approved = true;
		let trustError = "";
		if (outcome.status === "applied" && outcome.hash && !harness) {
			try {
				trustHashes(host.state.home, [outcome.hash]); // our own write: trust the new content explicitly
			} catch (e) {
				approved = false;
				trustError = e instanceof Error ? e.message : String(e);
			}
		}
		const tomb = verdictRow(p, outcome, { session: host.state.sessionId, root: host.state.project!.root });
		if (tomb) host.append(tomb);
		const id = p.kind === "create" ? basename(p.path) : p.reflex.id;
		if (outcome.status === "applied") {
			ctx.ui.notify(
				`reflex: applied ${p.kind} ${id}${approved ? "" : ` — written but not trusted, run /reflex trust: ${trustError}`}`,
				"info",
			);
		} else {
			ctx.ui.notify(`reflex: ${outcome.status} ${p.kind} ${id}: ${outcome.reason}`, "warning");
		}
		host.reloadReflexes();
		proposals = host.computeProposals(); // applied/stale selections disappear; nothing reapplies forever
		if (proposals.length === 0) break;
	}
	host.reloadReflexes();
};

/** Source text of a loaded rule or flow file, only while its bytes are still the loaded revision (hash-checked). */
const loadedSource = (path: string, hash: string): string | undefined => {
	const read = readBounded(path);
	if (read.content === undefined) return undefined;
	const text = read.content.toString("utf8");
	return sha256(text) === hash ? text : undefined;
};

/**
 * C1 sections of /reflex report (SPEC §10.2.2): flow counters, compiled-rule fires, labelled
 * token estimates and one trace block per traced rule. Pure read of this project's log (plus the
 * pooled log for harness rules); compiled provenance comes only from the trailing footer of the
 * exact bytes that are loaded, so an untrusted or edited file never contributes.
 */
const c1Sections = (host: CommandHost, rows: LogRow[], pool: { rows: LogRow[] } | undefined): string[][] => {
	const config = host.state.config;
	const own = config.learnedInRepo ? host.state.project!.root : undefined;
	const loaded = host.state.reflexes;

	const compiledRules: { id: string; hash: string }[] = [];
	for (const r of loaded) {
		const source = loadedSource(r.path, r.hash);
		if (source !== undefined && compiledProvenance(source) !== undefined) compiledRules.push({ id: `${r.scope}/${r.id}`, hash: r.hash });
	}
	const compiledFlows: { flow: string; hash: string; provenance: Provenance }[] = [];
	for (const f of host.state.flows) {
		const source = loadedSource(f.path, f.hash);
		const provenance = source === undefined ? undefined : compiledProvenance(source);
		if (provenance !== undefined) compiledFlows.push({ flow: `${f.scope}/${f.id}`, hash: f.hash, provenance });
	}

	// Traced rules: every learned rule (loaded or waiting on trust), plus any other loaded rule that
	// has live outcome evidence. Harness rules read the pooled log; a broken pool shows no numbers.
	const projectOutcomes = outcomesByHash(rows, own);
	const poolOutcomes = pool === undefined ? undefined : outcomesByHash(pool.rows);
	const files: Record<"project" | "harness", { id: string; content: string; trusted: boolean }[]> = { project: [], harness: [] };
	for (const { r, trusted } of [...loaded.map((r) => ({ r, trusted: true })), ...host.state.untrusted.map((r) => ({ r, trusted: false }))]) {
		const group = r.scope === "harness" ? "harness" : "project";
		const o = (group === "harness" ? poolOutcomes : projectOutcomes)?.get(r.hash);
		const measured = trusted && o !== undefined && o.treated.n + o.control.n > 0;
		if (!r.learned && !measured) continue;
		const content = loadedSource(r.path, r.hash);
		if (content !== undefined) files[group].push({ id: `${r.scope}/${r.id}`, content, trusted });
	}
	const links: { link: TraceLink; poolIncomplete: boolean }[] = [
		...traceLinks({ files: files.project, rows, config, root: own }).map((link) => ({ link, poolIncomplete: false })),
		...traceLinks({ files: files.harness, rows: pool?.rows ?? [], config }).map((link) => ({ link, poolIncomplete: pool === undefined })),
	];

	return [
		flowReportLines(flowStats(rows)),
		compiledReportLines(compiledFires(rows, compiledRules)),
		estimateReportLines(flowTokenEstimate(rows, compiledFlows)),
		...links.map(({ link, poolIncomplete }) => traceBlock(link, { poolIncomplete })),
	];
};

// report (#82): every learned rule, verdict tombstones, and activity since the last view.
// Read-only apart from the last-view stamp in <home>/report.json.
const runReport = (host: CommandHost, ctx: ExtensionContext): void => {
	host.reloadReflexes();
	// cutoff before any read: a row appended after the snapshot still falls after the stamp,
	// so it is guaranteed to appear in the next report instead of being skipped forever
	const cutoff = Date.now();
	const rows = host.state.log!.read();
	const reflexes = host.state.reflexes;
	const home = host.state.home;
	const pool = readPool(home);
	const pooled = pool.errors.length === 0;
	const evidence = evidenceRows({
		projectRules: reflexes.filter((r) => r.scope === "project" && r.learned),
		harnessRules: reflexes.filter((r) => r.scope === "harness"),
		projectRows: rows,
		pool: pooled ? pool : undefined,
		config: host.state.config,
		root: host.state.project!.root,
	});
	const reportPath = join(home, "report.json");
	let lastView: number | undefined;
	// bounded like every other home read: an oversized or unreadable stamp counts as absent
	const stampRead = readBounded(reportPath);
	if (stampRead.content !== undefined) {
		try {
			const stamp = JSON.parse(stampRead.content.toString("utf8")) as { lastView?: unknown };
			if (typeof stamp?.lastView === "number" && Number.isFinite(stamp.lastView)) lastView = stamp.lastView;
		} catch {
			// corrupt: first view
		}
	}
	const widest = pooled ? pool.rows : rows;
	const lines = [
		`reflex report — ${evidence.length} learned rule(s)${pooled ? `, pooled ${pool.projects} project log(s)` : " — pool incomplete"}`,
		...reportTable(evidence),
		...deletedLines(widest),
		...sinceLines(widest, lastView),
	];
	// the legacy block stays contiguous; each C1 section (and each traced rule) is its own blank-line-delimited block
	const sections = [lines, ...c1Sections(host, rows, pooled ? pool : undefined)];
	ctx.ui.notify(sections.filter((s) => s.length > 0).map((s) => s.join("\n")).join("\n\n"), "info");
	if (pooled) {
		try {
			// persist only after the report was delivered: a failed notify must not consume the
			// window; atomic owner-only replace (temp + rename), never an in-place truncation
			atomicHomeWrite(reportPath, `${JSON.stringify({ lastView: cutoff }, null, 2)}\n`);
		} catch (e) {
			ctx.ui.notify(`reflex: report shown but the last-view stamp was not written — the next report will repeat this window: ${e instanceof Error ? e.message : String(e)}`, "warning");
		}
	}
};

// status (default): also the fall-through for unknown input
const runStatus = (host: CommandHost, ctx: ExtensionContext, cmd: string): void => {
	const project = host.state.project!;
	host.reloadReflexes();
	const rows = host.state.log!.read();
	const reflexes = host.state.reflexes;
	const errors = host.state.errors;
	const untrustedFlows = host.state.untrustedFlows;
	const firedLines = rows
		.filter((r) => r.kind === "fired")
		.slice(-5)
		.map((r) =>
			r.kind === "fired" ? `  ${r.reflex} ${r.action}${r.shadow ? " (shadow)" : ""} on ${r.event}` : "",
		);
	const active = reflexes.filter((r) => r.state === "active").length;
	// evidence-state summary over every learned rule (#82): project rules from this log,
	// harness rules from the pool; an incomplete pool shows no partial numbers
	const pool = readPool(host.state.home);
	const evidence = evidenceRows({
		projectRules: reflexes.filter((r) => r.scope === "project" && r.learned),
		harnessRules: reflexes.filter((r) => r.scope === "harness"),
		projectRows: rows,
		pool: pool.errors.length > 0 ? undefined : pool,
		config: host.state.config,
		root: project.root,
	});
	// Raw deployed files come from the bounded loader, independently of rule applicability.
	// A refused/truncated inventory must never look like a complete deployment digest.
	const packFiles = host.state.packFiles;
	const packLines = packFiles === undefined ? ["pack inventory unavailable — loading refused or incomplete"] :
		[...packFiles.entries()]
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([pack, files]) => `pack ${pack}: ${files.length} file(s) digest ${sha256(files.length ? `${files.sort().join("\n")}\n` : "").slice(0, 12)}`);
 const judgeDiagnostic = judgeUnavailable(host.state.config);
	const untrustedCount = host.state.untrusted.length + host.state.untrustedProfiles.length;
	const lines = [
		`reflex project ${project.key}${host.state.paused ? " (paused)" : ""}`,
		`  ${reflexes.length} loaded (${active} active, ${reflexes.length - active} shadow)` +
		`${untrustedCount > 0 ? `, ${untrustedCount} untrusted` : ""}` +
		`${errors.length > 0 ? `, ${errors.length} invalid` : ""}`,
		`  host capabilities ${canonicalJSON(hostProfile("omp"))}`,
		...(judgeDiagnostic ? [`  ${judgeDiagnostic}`] : []),
		...(host.state.loadStopped.length > 0 ? [`  loading stopped at a cap (${host.state.loadStopped.join(", ")}): later rules in that domain are absent`] : []),
		...errors.slice(0, 5).map((e) => `  invalid ${e.path}: ${e.message}`),
		...(errors.length > 5 ? [`  … ${errors.length - 5} more invalid`] : []),
		...host.state.untrustedProfiles.map((p) => `  untrusted ${p.path}`),
		...packLines.map((l) => `  ${l}`),
		...((host.state.flows.length + untrustedFlows.length > 0) ? [`  ${host.state.flows.length} flow(s)${untrustedFlows.length > 0 ? `, ${untrustedFlows.length} untrusted` : ""}`] : []),
		...host.flowSummary().map((l) => `  ${l}`),
		...(firedLines.length > 0 ? ["  recent: ", ...firedLines] : []),
		...summarize(evidence).map((l) => `  ${l}`),
		`  ${host.state.pending.length} pending proposal(s) — /reflex review`,
	];
	ctx.ui.notify(lines.join("\n"), "info");
};

type Subcommand = {
	/** true when this entry claims the trimmed input */
	match(cmd: string): boolean;
	/** entries after the no-session gate in the original if-chain order */
	needsSession: boolean;
	run(host: CommandHost, ctx: ExtensionContext, cmd: string): void | Promise<void>;
};

/** Dispatch table in the original if-chain order; unknown input falls through to status. */
const STATUS: Subcommand = { match: () => true, needsSession: true, run: runStatus };
const SUBCOMMANDS: readonly Subcommand[] = [
	{ match: (cmd) => cmd === "help" || cmd === "?", needsSession: false, run: runHelp },
	{ match: (cmd) => cmd === "pause", needsSession: false, run: runPause },
	{ match: (cmd) => cmd === "resume", needsSession: false, run: runResume },
	{ match: (cmd) => cmd === "trust", needsSession: false, run: runTrust },
	{ match: (cmd) => cmd === "check" || cmd.startsWith("check "), needsSession: false, run: runCheck },
	{ match: (cmd) => cmd === "distill" || cmd === "distill harness", needsSession: true, run: runDistill },
	{ match: (cmd) => cmd === "global", needsSession: true, run: runGlobal },
	{ match: (cmd) => cmd === "learn", needsSession: true, run: runLearn },
	{ match: (cmd) => cmd === "review", needsSession: true, run: runReview },
	{ match: (cmd) => cmd === "report", needsSession: true, run: (host, ctx) => runReport(host, ctx) },
];

/**
 * Registers the /reflex command. The handler never throws into the host: internal
 * failures surface as an error notify, and even that notify is swallowed if broken.
 */
export function registerReflexCommand(pi: ExtensionAPI, host: CommandHost): void {
	pi.registerCommand("reflex", {
		description: "reflex status | report | check [flow] | learn | review | distill [harness] | global | trust | pause | resume | help",
		handler: async (args, ctx) => {
			try {
				host.state.flowUi = ctx;
				const cmd = args.trim();
				const sub = SUBCOMMANDS.find((s) => s.match(cmd)) ?? STATUS;
				// the gate sat between /reflex check and /reflex distill in the inline handler
				if (sub.needsSession) {
					const project = host.state.project;
					const log = host.state.log;
					if (!host.ready() || !project || !log) {
						ctx.ui.notify("reflex: no session yet", "warning");
						return;
					}
				}
				await sub.run(host, ctx, cmd);
			} catch (e) {
				try {
					ctx.ui.notify(`reflex: ${e instanceof Error ? e.message : String(e)}`, "error");
				} catch {
					// command must never throw into the host either
				}
			}
		},
	});
}
