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
import { readNumberOption } from "./option-values";
import { unknownOptionError } from "./unknown-option";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import {
	AGENT_SESSION_DECISION_LIMITS,
	type AgentSessionDecision,
} from "@tedix/api-contract/schemas/agent-session-decisions";
import {
	defaultOrganizationTarget,
	type OrganizationTarget,
} from "./agent-context-targets";
import {
	normalizeGitOrigin,
	repositoryTargetsByOrigin,
} from "./agent-context-git";
import { asciiJson } from "./hooks/agent-status-report";
import { classify } from "./hooks/decision-capture-redact";
import { cliRead, type ReadJson } from "./hooks/hook-io";
import {
	type Harness,
	type Json,
	type ParsedSession,
	type SessionFile,
	parseClaudeSession,
	parseCodexSession,
	parseLines,
	sessionFiles,
	sha,
} from "./learn-sessions";

export type Location =
	| { kind: "repo"; origin: string; repository: string }
	| { kind: "none" }
	| { kind: "unknown" };

function gitOrigin(directory: string): string | null | undefined {
	try {
		execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd: directory,
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		});
	} catch {
		return null;
	}
	try {
		return execFileSync("git", ["remote", "get-url", "origin"], {
			cwd: directory,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
	} catch {
		return undefined;
	}
}

/** Where a session ran: a repository (by origin), no repository, or unknown. */
export function locate(
	session: Pick<ParsedSession, "cwd" | "origin">,
	originOf: (directory: string) => string | null | undefined = gitOrigin,
): Location {
	const repo = (origin: string): Location => {
		const normalized = normalizeGitOrigin(origin);
		return {
			kind: "repo",
			origin: normalized,
			repository: basename(normalized) || normalized,
		};
	};
	if (session.origin) return repo(session.origin);
	if (!session.cwd) return { kind: "unknown" };
	// A removed Claude Code worktree still names its checkout.
	const marker = session.cwd.indexOf("/.claude/worktrees/");
	const directory =
		!existsSync(session.cwd) && marker > 0
			? session.cwd.slice(0, marker)
			: session.cwd;
	if (!existsSync(directory)) return { kind: "unknown" };
	const origin = originOf(directory);
	if (origin === null) return { kind: "none" };
	if (!origin) return { kind: "unknown" };
	return repo(origin);
}

export interface ImportPlan {
	files: number;
	sessions: Record<Harness, number>;
	skippedSessions: Record<string, number>;
	pairs: number;
	byTarget: Map<
		string,
		{ target: OrganizationTarget; decisions: AgentSessionDecision[] }
	>;
	unrouted: {
		unboundRepository: Record<string, number>;
		unknownLocation: number;
		noDefaultOrganization: number;
	};
}

export function targetKey(target: OrganizationTarget): string {
	return `${target.workspace}/${target.organization ?? target.org}`;
}

export type Unrouted = ImportPlan["unrouted"];

export function emptyUnrouted(): Unrouted {
	return {
		unboundRepository: {},
		unknownLocation: 0,
		noDefaultOrganization: 0,
	};
}

/** `locate`, cached per (origin, cwd) so each checkout is asked once. */
export function sessionLocator(
	originOf?: (directory: string) => string | null | undefined,
): (session: Pick<ParsedSession, "cwd" | "origin">) => Location {
	const cache = new Map<string, Location>();
	return (session) => {
		const key = `${session.origin ?? ""}\n${session.cwd ?? ""}`;
		const location = cache.get(key) ?? locate(session, originOf);
		cache.set(key, location);
		return location;
	};
}

/**
 * The organization a located session belongs to: its repository's binding, or
 * the default organization outside a repository. Anything else is counted in
 * `unrouted` (by `weight`) and gets no target; an organization is never guessed.
 */
export function routedTarget(
	location: Location,
	input: {
		targets: Map<string, OrganizationTarget>;
		defaultTarget: OrganizationTarget | undefined;
	},
	unrouted: Unrouted,
	weight: number,
): OrganizationTarget | undefined {
	if (location.kind === "repo") {
		const target = input.targets.get(location.origin);
		if (!target)
			unrouted.unboundRepository[location.repository] =
				(unrouted.unboundRepository[location.repository] ?? 0) + weight;
		return target;
	}
	if (location.kind === "none") {
		if (!input.defaultTarget) unrouted.noDefaultOrganization += weight;
		return input.defaultTarget;
	}
	unrouted.unknownLocation += weight;
	return undefined;
}

/** Extract, route and dedupe every pair; reads local files only. */
export function planImport(input: {
	files: SessionFile[];
	since?: string;
	limit?: number;
	targets: Map<string, OrganizationTarget>;
	defaultTarget: OrganizationTarget | undefined;
	originOf?: (directory: string) => string | null | undefined;
	read?: (path: string) => Json[];
}): ImportPlan {
	const plan: ImportPlan = {
		files: input.files.length,
		sessions: { "claude-code": 0, codex: 0 },
		skippedSessions: {},
		pairs: 0,
		byTarget: new Map(),
		unrouted: emptyUnrouted(),
	};
	const seen = new Set<string>();
	const locateSession = sessionLocator(input.originOf);
	const read = input.read ?? parseLines;
	const full = () => input.limit !== undefined && plan.pairs >= input.limit;
	for (const file of input.files) {
		if (full()) break;
		let rows: Json[];
		try {
			rows = read(file.path);
		} catch {
			continue;
		}
		const session =
			file.harness === "codex"
				? parseCodexSession(rows)
				: parseClaudeSession(rows);
		if (session.skipped) {
			plan.skippedSessions[session.skipped] =
				(plan.skippedSessions[session.skipped] ?? 0) + 1;
			continue;
		}
		const pairs = session.pairs.filter(
			(p) => !input.since || p.occurredAt >= input.since,
		);
		if (pairs.length === 0) continue;
		plan.sessions[session.harness]++;
		const location = locateSession(session);
		const target = routedTarget(location, input, plan.unrouted, pairs.length);
		if (!target) continue;
		const key = targetKey(target);
		for (const p of pairs) {
			// Forks and resumed sessions replay turns: one pair per reply moment.
			const identity = `${session.harness}\n${p.occurredAt}\n${sha(p.reply)}`;
			if (seen.has(identity)) continue;
			seen.add(identity);
			if (full()) break;
			let bucket = plan.byTarget.get(key);
			if (!bucket) {
				bucket = { target, decisions: [] };
				plan.byTarget.set(key, bucket);
			}
			bucket.decisions.push({
				harness: session.harness,
				sessionId: session.sessionId,
				turnId: p.turnId,
				repository: location.kind === "repo" ? location.repository : null,
				...(session.branch ? { branch: session.branch.slice(0, 200) } : {}),
				topic: classify(p.reply),
				occurredAt: new Date(p.occurredAt).toISOString(),
				agentMessage: p.agentMessage,
				reply: p.reply,
			});
			plan.pairs++;
		}
	}
	return plan;
}

export const learnUsage = `Teach Tedix from your past local agent sessions

  tedix learn import-memory --directory <path> [--date YYYY-MM-DD] [--type feedback|project] [--repository <origin>] [--manifest <file>] [--apply]

Previews eligible feedback and project notes. Reference and stale notes are skipped.
--apply uploads bounded candidates with file evidence; project notes await review.

  tedix learn onboard [--dry-run [--with-model]] [--since <YYYY-MM-DD>] [--no-model] [--wait]

Runs import-sessions, profile, analyze-sessions and context below, in that
order: what a new member runs once. It works in the background and returns at once
(--wait stays in the foreground); its proposals arrive in your Tedix inbox.
Run it again to resume a run that stopped. Nothing reaches the shared board
until you accept a proposal, in Tedix (Work > Needs you), in chat or with
tedix learn review.

--dry-run quickly previews session counts per host and organization, preference
note counts and topic candidates from titles locally, without a model or board
matching. Nothing is saved or sent. --dry-run --with-model runs the full model
preview in the foreground and takes a few minutes.

  tedix learn profile [--dry-run] [--no-upload] [--since <YYYY-MM-DD>] [--space <workspace-id>] [--json]

Reads every local transcript in full (sub-agents and supervisor runs too) and
writes "What Tedix knows about you" to your own Tedix space: your active
projects linked to the board, open loops, workflows Tedix could take over,
the people you work with, how you work, and three things it can do now, which
also arrive as inbox proposals. Your local claude (haiku, else codex)
summarises each session, then each workstream, then you; summaries are cached
so a re-run reads only new sessions. Only the document and the proposals are
uploaded. --dry-run counts without a model; --no-upload keeps the document in
a local preview.

  tedix learn import-sessions [--dry-run] [--since <YYYY-MM-DD>] [--limit <n>] [--no-mine] [--json]

Reads your Claude Code transcripts (~/.claude/projects) and Codex sessions
(~/.codex/sessions, ~/.codex/archived_sessions) on this machine and sends only
decision pairs: the redacted tail of the agent's last message before each of
your replies, and your redacted reply. Tool output, injected context, pasted
logs, slash commands and sub-agent threads stay local; no transcript is uploaded.

A session in a repository goes to the organization that repository is bound
to (tedix setup agents context bind); a session outside any repository goes to
your default organization. Anything else is skipped and counted.
Preference notes your agents keep (Claude Code user and feedback memories,
the preference section of Codex's memory summary) are sent the same way.
Re-running is safe: imported turns are recognized and not recorded twice.
After the upload your decisions are mined into personal lessons (--no-mine
skips that; the nightly reflection also mines them).

--dry-run prints counts and five samples and sends nothing.

  tedix learn analyze-sessions [--dry-run] [--since <YYYY-MM-DD>]
      [--project [<workspace>/<organization>=]<project-id>] [--no-model] [--json]

Reads the same sessions whole and keeps, per organization, one Work Item for
each of: repeated requests (skill or command candidates), friction hotspots
(repeated tool errors, retry loops, denials, stalls) and a decision log. Only
counts and short redacted paraphrases are sent; a re-run updates the same three
items. Decisions are extracted by your local claude CLI (--no-model skips them).
--project files new items under that project; existing items are found and
updated in place. Each person's run replaces only their own section.

  tedix learn context [--dry-run] [--since <YYYY-MM-DD>] [--no-model] [--json]
  tedix learn review [--accept <numbers|all>] [--reject <numbers|all>] [--json]

context finds the tasks, goals and projects your sessions show (session titles,
Codex goals, your first requests; grouped by your local claude CLI unless
--no-model) and matches each against the organization's projects and Work,
read-only. Work already on the board is reported, never filed again; a task
that fits a project becomes a proposal in your Tedix inbox, and a body of work
no project or epic fits becomes one epic proposal with its tasks. review asks
about each open proposal; accepting creates the Work, declining is remembered.
Proposal numbers run across all organizations shown by review.
Re-running either command asks and creates nothing twice.`;

export interface LearnDeps {
	home?: string;
	read?: ReadJson;
	write?: (line: string) => void;
	targets?: Map<string, OrganizationTarget>;
	defaultTarget?: OrganizationTarget | undefined;
	/** Retry pause (tests). */
	sleep?: (ms: number) => Promise<void>;
}

export function parseLearningDate(value: string, flag: string): Date {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
		throw new Error(`${flag} must be a date, e.g. 2026-01-01`);
	const [year, month, day] = value.split("-").map(Number);
	const date = new Date(Date.UTC(year!, month! - 1, day));
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month! - 1 ||
		date.getUTCDate() !== day
	)
		throw new Error(`${flag} must be a date, e.g. 2026-01-01`);
	return date;
}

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

export async function runLearnCommand(
	argv: string[],
	deps: LearnDeps = {},
): Promise<number> {
	const write = deps.write ?? ((line: string) => console.log(line));
	const [action, ...args] = argv;
	if (!action || action === "--help" || action === "-h" || action === "help") {
		write(learnUsage);
		return 0;
	}
	if (action === "import-memory") {
		const { runMemoryImport } = await import("./learn-memory");
		return runMemoryImport(args, deps);
	}
	if (action === "analyze-sessions") {
		const { runAnalyzeSessions } = await import("./learn-analyze");
		return runAnalyzeSessions(args, deps);
	}
	if (action === "profile") {
		const { runProfile } = await import("./learn-profile");
		return runProfile(args, deps);
	}
	if (action === "context" || action === "review" || action === "onboard") {
		if (action === "context")
			return (await import("./learn-context")).runContext(args, deps);
		if (action === "review")
			return (await import("./learn-review")).runReview(args, deps);
		return (await import("./learn-onboard")).runOnboard(args, deps);
	}
	if (action !== "import-sessions") {
		write(learnUsage);
		return 2;
	}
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
