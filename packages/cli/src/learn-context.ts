/**
 * `tedix learn context` and `tedix learn review`: turn a person's local Claude
 * Code and Codex sessions into proposals for the shared Work board, without
 * creating duplicates.
 *
 * 1. Extract (local). Each session becomes a short digest: the host's own
 *    session title (Claude Code ai-title, Codex thread name or Codex goal) and
 *    the first few things the person typed, scrubbed and bounded. The
 *    person's own `claude` CLI (else their `codex`) groups the digests into
 *    typed candidates (task, goal, project) with a confidence and the
 *    sessions that cite them, and names the people it saw, whose names are
 *    then taken out of every session title; without a model each titled
 *    session is a candidate. A candidate survives when two or more sessions
 *    share it, it carries a Codex goal, or the model is confident.
 * 2. Match (read-only). Code Mode programs read the organization's projects
 *    and its proposed, accepted, completed and cancelled Work (the last two
 *    since the earliest session) and return, per candidate, the closest items
 *    by IDF-weighted word overlap, plus every open project for the model.
 *    Only candidate and session titles go up; nothing is stored.
 * 3. Judge (local). Two model votes decide per candidate whether an existing
 *    item already covers it, and otherwise which project (and open parent
 *    item) it belongs under. A close call gets one focused second look that
 *    tells the same work from a broader item it belongs under; without a
 *    model, score thresholds decide.
 * 4. Propose. Covered candidates are reported, never written. A candidate
 *    with a project becomes a proposal in the person's Tedix inbox (a Work
 *    interaction, see learn-proposals.ts); a project or goal with three or
 *    more of its own tasks and no item on the board becomes one epic proposal
 *    with those tasks under it. The rest is listed and never filed. Nothing
 *    reaches the shared board until the person accepts, in Tedix OS, in chat
 *    or with `tedix learn review`; the inbox is checked first, so a re-run
 *    never asks or creates twice.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { LearnDeps } from "./learn-options";
import { type SessionFile, sessionFiles } from "./learn-sessions";
import {
	planContext,
	statePath,
	readState,
	decidedFor,
	writeState,
} from "./learn-context-notes";
import { defaultOrganizationTarget } from "./agent-context-targets";
import { repositoryTargetsByOrigin } from "./agent-context-git";
import {
	type Json,
	type Proposal,
	extractCandidates,
} from "./learn-context-candidates";
import {
	type BoardMatches,
	matchBoard,
	withProjectKeys,
} from "./learn-context-board";
import { judge } from "./learn-context-judge";
import { publishSource, proposalRequest } from "./learn-proposals";
import { localModel, type RunModel } from "./learn-analyze-models";
import { cliRead } from "./hooks/cli-json-read";
import {
	askedFor,
	askedProposals,
	cachedModel,
	caller,
	codexGoals,
	codexThreadNames,
	contextOptions,
	renderTarget,
	stateDirectory,
} from "./learn-context-options";

export interface ContextDeps extends LearnDeps {
	runModel?: RunModel;
	files?: SessionFile[];
	readFile?: (path: string) => Json[];
	originOf?: (directory: string) => string | null | undefined;
	/** Where proposals and decisions are kept (tests). */
	stateDir?: string;
	/** Asks the person one review question (tests); a terminal otherwise. */
	ask?: (question: string) => Promise<string>;
	/** Starts the background onboarding worker (tests); a detached CLI otherwise. */
	startWorker?: (args: string[], log: string) => number | undefined;
	/** Whether a process is still running (tests). */
	alive?: (pid: number) => boolean;
}

/** `tedix learn context`: match local work against the board, propose the rest. */
export async function runContext(
	args: string[],
	deps: ContextDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const options = contextOptions("learn context", args, [
		"--dry-run",
		"--json",
		"--no-model",
		"--since",
	]);
	const home = deps.home ?? homedir();
	const plan = planContext({
		files: deps.files ?? sessionFiles(home),
		since: options.since,
		targets: deps.targets ?? repositoryTargetsByOrigin(),
		defaultTarget:
			"defaultTarget" in deps
				? deps.defaultTarget
				: defaultOrganizationTarget(),
		titles: codexThreadNames(home),
		goals: await codexGoals(home),
		originOf: deps.originOf,
		read: deps.readFile,
	});
	const read = deps.read ?? cliRead;
	const stateDir = deps.stateDir ?? stateDirectory();
	// The person's own claude, else their codex; neither means no model.
	const local = options.noModel
		? undefined
		: (deps.runModel ?? localModel()?.run);
	const model = local
		? cachedModel(local, join(stateDir, "model-cache.json"), !options.dryRun)
		: null;
	const runModel = model?.run ?? null;
	const report: Json = {
		files: plan.files,
		unrouted: plan.unrouted,
		targets: {},
	};
	let failed = false;
	for (const [key, { target, sessions }] of plan.byTarget) {
		const entry: Json = { sessions: sessions.length };
		report.targets[key] = entry;
		try {
			const call = caller(read, target);
			const candidates = await extractCandidates(sessions, runModel);
			entry.candidates = candidates.length;
			const board: BoardMatches = candidates.length
				? await matchBoard(candidates, call, Boolean(runModel))
				: { me: null, scanned: {}, matches: {} };
			const digests = new Map(sessions.map((s) => [s.sessionId, s]));
			const citations = new Map(
				candidates.map((c) => [
					c.key,
					c.sessions.flatMap((id) => {
						const s = digests.get(id);
						return s
							? [
									{
										harness: s.harness,
										session: s.sessionId,
										title: s.title,
										at: s.from,
									},
								]
							: [];
					}),
				]),
			);
			const cite = (p: Proposal): Proposal => ({
				...p,
				citations: citations.get(p.key) ?? [],
				...(p.children ? { children: p.children.map(cite) } : {}),
			});
			const proposals = await withProjectKeys(
				(await judge(candidates, board, runModel, new Map())).map(cite),
				call,
			);
			const path = statePath(target, stateDir);
			const prior = readState(path);
			// Decisions belong to the person who made them.
			const decided =
				prior && (!board.me || prior.userId === board.me.id)
					? prior.decided
					: {};
			// What the member was already asked, in any state, on any machine.
			const inbox = candidates.length
				? await askedProposals(call, false)
				: null;
			if (inbox?.truncated)
				throw new Error(
					"Your inbox has more pages after the 30-page limit. Skipping proposal updates.",
				);
			const fresh = (p: Proposal) =>
				!decidedFor(p, decided) && !askedFor(p, inbox?.rows ?? []);
			const open = proposals.filter((p) => p.action === "create");
			const pending = open
				.filter(fresh)
				.map((p) =>
					p.children ? { ...p, children: p.children.filter(fresh) } : p,
				);
			let published = false;
			if (pending.length && !options.dryRun) {
				if (!board.me)
					throw new Error(
						"your Tedix profile could not be read, so proposals cannot be addressed to you",
					);
				const me = board.me;
				const who = me.name.split(/\s+/)[0] || "a member";
				const result = await call(
					publishSource(
						pending.map((p) => ({
							key: p.key,
							request: proposalRequest(p, who, me.id),
						})),
					),
				);
				const problems = pending
					.map((p) => result[p.key])
					.filter((r: Json | undefined) => !r?.id)
					.map((r: Json | undefined) =>
						String(r?.error ?? r?.skipped ?? "not sent"),
					);
				if (problems.some((_, i) => !result[pending[i]!.key]?.skipped))
					failed = true;
				if (problems.length)
					entry.publishErrors = [...new Set(problems)].slice(0, 3);
				published = problems.length < pending.length;
			}
			Object.assign(entry, {
				tracked: proposals.filter((p) => p.action === "tracked"),
				proposals: pending,
				published,
				unplaced: proposals.filter((p) => p.action === "unplaced"),
				alreadyDecided: open.length - pending.length,
				scanned: board.scanned,
				state: path,
			});
			if (!options.dryRun)
				writeState(path, {
					version: 1,
					target,
					userId: board.me?.id ?? prior?.userId ?? null,
					userName: board.me?.name ?? prior?.userName ?? null,
					generatedAt: new Date().toISOString(),
					proposals: pending,
					unplaced: entry.unplaced,
					tracked: entry.tracked,
					decided,
				});
		} catch (error) {
			failed = true;
			entry.error = (
				error instanceof Error ? error.message : String(error)
			).slice(0, 300);
		}
	}
	model?.save();
	if (options.json) {
		write(JSON.stringify(report));
		return failed ? 2 : 0;
	}
	const lines: string[] = [];
	for (const [key, entry] of Object.entries<Json>(report.targets)) {
		lines.push(...renderTarget(key, entry));
		if (entry.publishErrors)
			lines.push(`  Not sent: ${entry.publishErrors.join("; ")}`);
		lines.push("");
	}
	const unbound = Object.keys(plan.unrouted.unboundRepository);
	if (unbound.length)
		lines.push(
			`Skipped repositories not bound to an organization: ${unbound.join(", ")} (bind one with tedix setup agents context bind).`,
		);
	const pending = Object.values<Json>(report.targets).reduce(
		(n, e) => n + (e.proposals?.length ?? 0),
		0,
	);
	if (!plan.byTarget.size) lines.push("No sessions found to learn from.");
	else if (options.dryRun) lines.push("Dry run: nothing was saved or sent.");
	else if (pending)
		lines.push(
			"Next: open Tedix > Work > Needs you and accept or decline your proposals.",
		);
	else if (
		Object.values<Json>(report.targets).some((e) => e.alreadyDecided > 0)
	)
		lines.push(
			"Nothing new to propose. Earlier proposals you have not answered stay in your Tedix inbox (tedix learn review lists them).",
		);
	else lines.push("Nothing to review: the board already covers your work.");
	write(lines.join("\n"));
	return failed ? 2 : 0;
}
