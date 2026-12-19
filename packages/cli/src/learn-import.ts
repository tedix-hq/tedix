/**
 * `tedix learn import-sessions`: teach Tedix from a person's own past local
 * agent sessions (Claude Code transcripts under ~/.claude/projects, Codex
 * rollouts under ~/.codex/sessions and ~/.codex/archived_sessions).
 *
 * Only decision pairs leave the machine: the redacted tail of the agent's last
 * message before a genuine user reply, and that redacted reply. Tool output,
 * host and hook injections, pasted logs and code, slash commands, sub-agent
 * and automation threads are dropped; whole transcripts are never uploaded.
 *
 * Each session goes to the organization its repository is bound to
 * (`tedix setup agents context`); a session outside any repository goes to the
 * default organization (the one hooks use outside a repository). A repository
 * session with no unambiguous binding is skipped and counted, never guessed.
 * After the upload the caller's own decisions are mined into personal lessons.
 */
import {
	AGENT_SESSION_DECISION_LIMITS,
	type AgentSessionDecision,
} from "@tedix/api-contract/schemas/agent-session-decisions";
import { repositoryTargetsByOrigin } from "./agent-context-git";
import { defaultOrganizationTarget } from "./agent-context-targets";
import { asciiJson } from "./hooks/agent-status-report";
import { cliRead } from "./hooks/cli-json-read";
import { planImport, type ImportPlan } from "./learn-import-plan";
import { sessionLocator } from "./learn-location";
import { parseLearningDate, type LearnDeps } from "./learn-options";
import { sessionFiles, type Json } from "./learn-sessions";
import { readNumberOption } from "./option-values";
import { unknownOptionError } from "./unknown-option";

function option(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	if (index < 0) return undefined;
	const value = args[index + 1];
	if (!value || value.startsWith("--"))
		throw new Error(`${name} needs a value`);
	return value;
}

function summary(plan: ImportPlan) {
	return {
		files: plan.files,
		sessions: plan.sessions,
		skippedSessions: plan.skippedSessions,
		pairs: plan.pairs,
		targets: Object.fromEntries(
			[...plan.byTarget].map(([key, bucket]) => [
				key,
				{
					pairs: bucket.decisions.length,
					repositories: bucket.decisions.reduce<Record<string, number>>(
						(acc, d) => {
							const repo = d.repository ?? "(no repository)";
							acc[repo] = (acc[repo] ?? 0) + 1;
							return acc;
						},
						{},
					),
				},
			]),
		),
		unrouted: plan.unrouted,
	};
}

function samples(plan: ImportPlan, count: number): AgentSessionDecision[] {
	const all = [...plan.byTarget.values()].flatMap((b) => b.decisions);
	if (all.length <= count) return all;
	const step = all.length / count;
	return Array.from({ length: count }, (_, i) => all[Math.floor(i * step)]!);
}

const CALL_TIMEOUT_MS = 120_000;
const MAX_MINE_PASSES = 8;
/** A mining pass outlives the gateway wait and keeps running server-side; give
 * it time to finish before asking again, so passes do not overlap. */
const MINE_TIMEOUT_PAUSE_MS = 60_000;
const IMPORT_ATTEMPTS = 3;
/** Pause before a retry; the gateway rate-limits bursts of writes. */
const RETRY_PAUSE_MS = 5_000;

export async function runImportSessions(
	args: string[],
	deps: LearnDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const known = new Set([
		"--dry-run",
		"--since",
		"--limit",
		"--no-mine",
		"--json",
	]);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!known.has(arg))
			throw unknownOptionError("learn import-sessions", arg, known);
		if (arg === "--since" || arg === "--limit") i++;
	}
	const sinceArg = option(args, "--since");
	const since = sinceArg ? parseLearningDate(sinceArg, "--since") : undefined;
	const limitArg = option(args, "--limit");
	const limit =
		limitArg === undefined ? undefined : readNumberOption("--limit", limitArg);
	const dryRun = args.includes("--dry-run");
	const json = args.includes("--json");

	const targets = deps.targets ?? repositoryTargetsByOrigin();
	const defaultTarget =
		"defaultTarget" in deps ? deps.defaultTarget : defaultOrganizationTarget();
	const plan = planImport({
		files: sessionFiles(deps.home),
		since: since?.toISOString(),
		limit,
		targets,
		defaultTarget,
	});
	// Preference notes the person's agents already keep join as personal
	// decisions; idempotent per note text like every other pair.
	const { memoryNotes, planNotes } = await import("./learn-context-notes");
	const notes = planNotes({
		notes: memoryNotes(deps.home),
		targets,
		defaultTarget,
		locate: sessionLocator(),
		unrouted: plan.unrouted,
	});
	let noteCount = 0;
	for (const [key, { target, decisions }] of notes) {
		const bucket = plan.byTarget.get(key) ?? { target, decisions: [] };
		plan.byTarget.set(key, bucket);
		bucket.decisions.push(...decisions);
		noteCount += decisions.length;
	}
	const report: Json = { ...summary(plan), preferenceNotes: noteCount };
	if (dryRun) {
		report.samples = samples(plan, 5);
		write(json ? JSON.stringify(report) : JSON.stringify(report, null, 2));
		return 0;
	}
	const read = deps.read ?? cliRead;
	const pause =
		deps.sleep ??
		((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
	let failed = false;
	const results: Json = {};
	for (const [key, { target, decisions }] of plan.byTarget) {
		const command = [
			"-w",
			target.workspace,
			...(target.organization ? ["--organization", target.organization] : []),
			"code",
		];
		const call = async (source: string): Promise<Json> => {
			const result = await read(command, CALL_TIMEOUT_MS, source);
			// Code Mode reports a failed tool call as a value, not an exit code.
			if (result.ok === false)
				throw new Error(String(result.error ?? "tool call failed"));
			return result;
		};
		const outcome = {
			recorded: 0,
			duplicates: 0,
			failedBatches: 0,
			errors: [] as string[],
			mining: null as Json | null,
		};
		const note = (error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			if (outcome.errors.length < 3 && !outcome.errors.includes(message))
				outcome.errors.push(message.slice(0, 200));
		};
		for (
			let i = 0;
			i < decisions.length;
			i += AGENT_SESSION_DECISION_LIMITS.perCall
		) {
			const batch = decisions.slice(
				i,
				i + AGENT_SESSION_DECISION_LIMITS.perCall,
			);
			const source = `async () => await tedis.import_agent_session_decisions(${asciiJson({ decisions: batch })})`;
			let done = false;
			// Idempotent per turn, so a retry after a lost response is safe.
			for (let attempt = 0; attempt < IMPORT_ATTEMPTS && !done; attempt++) {
				try {
					const result = await call(source);
					outcome.recorded += Number(result.recorded ?? 0);
					outcome.duplicates += Number(result.duplicates ?? 0);
					done = true;
				} catch (error) {
					note(error);
					await pause(RETRY_PAUSE_MS * (attempt + 1));
				}
			}
			if (!done) {
				outcome.failedBatches++;
				failed = true;
			}
		}
		if (!args.includes("--no-mine")) {
			const mining = {
				passes: 0,
				factsWritten: 0,
				factsSuperseded: 0,
				timedOut: 0,
				done: false,
			};
			while (mining.passes + mining.timedOut < MAX_MINE_PASSES) {
				let result: Json;
				try {
					result = await call(
						"async () => await tedis.mine_agent_session_lessons({})",
					);
				} catch (error) {
					// The gateway stops waiting before a large pass ends; the pass
					// itself keeps writing, so ask again to continue it.
					mining.timedOut++;
					note(error);
					await pause(MINE_TIMEOUT_PAUSE_MS);
					continue;
				}
				// The run continues server-side; let it finish before asking again.
				if (result.inProgress === true) {
					mining.timedOut++;
					await pause(MINE_TIMEOUT_PAUSE_MS);
					continue;
				}
				mining.passes++;
				const changed =
					Number(result.factsWritten ?? 0) +
					Number(result.factsSuperseded ?? 0);
				mining.factsWritten += Number(result.factsWritten ?? 0);
				mining.factsSuperseded += Number(result.factsSuperseded ?? 0);
				// Another cap (proposals) may stay hit; stop once lessons stop changing.
				if (!result.budgetHit || changed === 0) {
					mining.done = true;
					break;
				}
			}
			if (!mining.done) failed = true;
			outcome.mining = mining;
		}
		results[key] = outcome;
		if (!json) write(`${key}: ${JSON.stringify(outcome)}`);
	}
	report.results = results;
	write(json ? JSON.stringify(report) : JSON.stringify(summary(plan), null, 2));
	return failed ? 2 : 0;
}
