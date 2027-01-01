/**
 * One week of recorded credit use: who and what it was for, what finished,
 * and which runs cost the most or failed. Nothing is estimated: a run or a
 * person that no record names is reported as such.
 */

import type {
	WeeklyUsage,
	WeeklyUsageRow,
	WeeklyUsageRun,
	WeeklyUsageRunStatus,
} from "@tedix/api-contract/schemas/billing-weekly-usage";
import {
	listHomeReplyRunIds,
	listRunOutcomeRecords,
	listWeeklyCredits,
	listWeeklyRunCharges,
	listWeeklyRunResults,
} from "@tedix/db/queries/billing/weekly-usage";
import type { WorkspaceRuntimeRpc } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import { getMembersByOrganization } from "@tedix/db/queries/member-memberships";
import { getTedisByOrganization } from "@tedix/db/queries/tedi-roster";
import type { DbClient } from "@tedix/db/client";

const DAY_MS = 86_400_000;
const LISTED_RESULTS = 20;
const TURN_BATCH = 500;

/** The Monday-to-Sunday UTC week holding `date`, or last week without one. */
export function usageWeek(date: string | undefined, now: Date) {
	const at = Date.parse(date ?? "") || now.getTime() - 7 * DAY_MS;
	const day = new Date(at);
	const monday =
		Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) -
		((day.getUTCDay() + 6) % 7) * DAY_MS;
	return {
		week: new Date(monday).toISOString().slice(0, 10),
		from: new Date(monday).toISOString(),
		to: new Date(monday + 7 * DAY_MS).toISOString(),
		admittedFrom: new Date(monday - DAY_MS).toISOString(),
	};
}

type Records = {
	scope: WeeklyUsage["scope"];
	window: { week: string; from: string; to: string };
	userId: string | null;
	credits: Awaited<ReturnType<typeof listWeeklyCredits>>;
	charges: Awaited<ReturnType<typeof listWeeklyRunCharges>>;
	outcomes: Awaited<ReturnType<typeof listRunOutcomeRecords>>;
	turns: Awaited<ReturnType<WorkspaceRuntimeRpc["readTurnOutcomes"]>>;
	homeReplies: string[];
	results: Awaited<ReturnType<typeof listWeeklyRunResults>>;
	people: Map<string, string>;
	tedis: Map<string, string>;
};

type Run = {
	runId: string;
	credits: number;
	userId: string | null;
	tediId: string | null;
	workItemId: string | null;
	workspaceId: string | null;
};

function runsOf(charges: Records["charges"]) {
	const runs = new Map<string, Run>();
	for (const charge of charges) {
		if (!charge.runId) continue;
		const run = runs.get(charge.runId) ?? {
			runId: charge.runId,
			credits: 0,
			userId: null,
			tediId: null,
			workItemId: null,
			workspaceId: null,
		};
		run.credits += charge.credits;
		run.userId ??= charge.userId;
		run.tediId ??= charge.tediId;
		run.workItemId ??= charge.workItemId;
		run.workspaceId ??= charge.workspaceId;
		runs.set(run.runId, run);
	}
	return runs;
}

const ATTEMPT_STATUS: Record<string, WeeklyUsageRunStatus> = {
	succeeded: "succeeded",
	landed_unverified: "succeeded",
	waiting_on_user: "succeeded",
	failed: "failed",
	rejected: "failed",
	cancelled: "stopped",
	expired: "stopped",
};
const RUN_STATUS: Record<string, WeeklyUsageRunStatus> = {
	completed: "succeeded",
	finished: "succeeded",
	skipped: "stopped",
	failed: "failed",
	canceled: "stopped",
	cancelled: "stopped",
	queued: "running",
	running: "running",
	paused: "running",
	waiting: "running",
	requires_approval: "running",
	"run.completed": "succeeded",
	"run.failed": "failed",
	"run.canceled": "stopped",
};

export function buildWeeklyUsage(records: Records): WeeklyUsage {
	const { outcomes, results, window } = records;
	const runs = runsOf(records.charges);
	const turns = new Map(records.turns.map((turn) => [turn.turnId, turn]));
	const attempts = new Map(
		outcomes.attempts.map((attempt) => [attempt.runId, attempt]),
	);
	const home = new Map(outcomes.home.map((run) => [run.runId, run]));
	const skills = new Map(outcomes.skills.map((run) => [run.runId, run]));
	const tediEnds = new Map<string, string>();
	const messages = new Map<string, Set<string>>();
	const reply = (runId: string, id: string) =>
		messages.set(runId, (messages.get(runId) ?? new Set()).add(id));
	for (const event of outcomes.tedi) {
		if (!event.runId) continue;
		if (event.kind === "message.completed")
			reply(event.runId, event.messageId ?? event.runId);
		else tediEnds.set(event.runId, event.kind);
	}
	for (const turn of records.turns)
		if (turn.replied) reply(turn.turnId, turn.turnId);
	for (const runId of records.homeReplies) reply(runId, runId);

	const items = new Map(results.items.map((item) => [item.id, item]));
	const finished = (id: string) => {
		const item = items.get(id);
		return (
			item?.disposition === "completed" &&
			item.completedAt !== null &&
			item.completedAt >= window.from &&
			item.completedAt < window.to
		);
	};
	const files = new Map<string, Map<string, WeeklyUsage["files"][number]>>();
	const addFile = (
		runId: string | null,
		id: string,
		title: string,
		href: string,
	) => {
		if (!runId || !runs.has(runId)) return;
		const own = files.get(runId) ?? new Map();
		files.set(runId, own.set(id, { id, title, href }));
	};
	for (const file of results.artifacts)
		addFile(file.runId, file.id, file.title, `/team/${file.tediId}`);
	for (const output of results.outputs)
		addFile(output.runId, output.id, output.title, `/outputs/${output.id}`);

	const described = [...runs.values()].map((run) => {
		const attempt = attempts.get(run.runId);
		const workItemId =
			run.workItemId ??
			attempt?.workItemId ??
			home.get(run.runId)?.workItemId ??
			null;
		const turn = turns.get(run.runId);
		const raw =
			turn?.status ??
			home.get(run.runId)?.status ??
			skills.get(run.runId)?.status ??
			tediEnds.get(run.runId);
		const status: WeeklyUsageRunStatus =
			(raw ? RUN_STATUS[raw] : undefined) ??
			(attempt
				? attempt.outcome
					? (ATTEMPT_STATUS[attempt.outcome] ?? "unknown")
					: "running"
				: "unknown");
		const item = workItemId ? items.get(workItemId) : undefined;
		const kind: WeeklyUsageRun["kind"] = turn
			? "chat"
			: attempt
				? "work"
				: home.has(run.runId)
					? "home"
					: skills.has(run.runId)
						? "skill"
						: tediEnds.has(run.runId)
							? "tedi"
							: run.workspaceId
								? "chat"
								: "other";
		const id = encodeURIComponent;
		const href =
			kind === "chat"
				? turn && run.userId !== null && run.userId === records.userId
					? `/chat?conversation=${id(turn.conversationId)}`
					: run.workspaceId
						? `/chat?workspace=${id(run.workspaceId)}`
						: null
				: attempt
					? `/work/items/${id(attempt.workItemId)}?attempt=${id(attempt.id)}`
					: kind === "home"
						? `/work/executions/${id(run.runId)}`
						: kind === "skill"
							? `/work/runs/${id(run.runId)}`
							: workItemId
								? `/work/items/${id(workItemId)}`
								: run.tediId
									? `/team/${id(run.tediId)}`
									: null;
		const view: WeeklyUsageRun = {
			runId: run.runId,
			kind,
			title: item?.title ?? null,
			href,
			person: run.userId ? (records.people.get(run.userId) ?? null) : null,
			tedi: run.tediId ? (records.tedis.get(run.tediId) ?? null) : null,
			status,
			credits: run.credits,
		};
		return {
			...run,
			view,
			projectId: item?.projectId ?? null,
			task: workItemId && finished(workItemId) ? workItemId : null,
		};
	});
	described.sort(
		(a, b) => b.credits - a.credits || a.runId.localeCompare(b.runId),
	);

	const counts = (own: typeof described) => ({
		tasks: new Set(own.flatMap((run) => run.task ?? [])).size,
		files: new Set(
			own.flatMap((run) => [...(files.get(run.runId)?.keys() ?? [])]),
		).size,
		messages: own.reduce(
			(sum, run) => sum + (messages.get(run.runId)?.size ?? 0),
			0,
		),
	});
	/** One line per key; the credits come from `amounts`, results from runs. */
	const rows = (
		amounts: { id: string | null; credits: number }[],
		runKey: (run: (typeof described)[number]) => string | null,
		name: (id: string) => string,
	): WeeklyUsageRow[] => {
		const credits = new Map<string | null, number>();
		for (const amount of amounts)
			credits.set(amount.id, (credits.get(amount.id) ?? 0) + amount.credits);
		return [...credits]
			.filter(([, value]) => value > 0)
			.map(([id, value]) => ({
				id,
				name: id === null ? null : name(id),
				credits: value,
				...counts(described.filter((run) => runKey(run) === id)),
			}))
			.sort(
				(a, b) =>
					Number(a.id === null) - Number(b.id === null) ||
					b.credits - a.credits,
			);
	};

	const totalCredits = records.credits.reduce(
		(sum, row) => sum + row.credits,
		0,
	);
	// The ledger does not say which project; each call's charge does.
	const linked = described.flatMap((run) =>
		run.projectId ? [{ id: run.projectId, credits: run.credits }] : [],
	);
	const unlinked = Math.max(
		totalCredits - linked.reduce((sum, run) => sum + run.credits, 0),
		0,
	);
	const projectNames = new Map(
		results.items.map((item) => [item.projectId, item.projectName]),
	);
	const unsuccessful = described.filter(
		(run) => run.view.status === "failed" || run.view.status === "stopped",
	);
	return {
		...window,
		scope: records.scope,
		recorded: records.credits.length > 0 || described.length > 0,
		totalCredits,
		totals: counts(described),
		people: rows(
			records.credits.map((row) => ({ id: row.userId, credits: row.credits })),
			(run) => run.userId,
			(id) => records.people.get(id) ?? id,
		),
		tedis: rows(
			records.credits.map((row) => ({ id: row.tediId, credits: row.credits })),
			(run) => run.tediId,
			(id) => records.tedis.get(id) ?? id,
		),
		projects: rows(
			[...linked, { id: null, credits: unlinked }],
			(run) => run.projectId,
			(id) => projectNames.get(id) ?? id,
		),
		topRuns: described.slice(0, 3).map((run) => run.view),
		unsuccessful: {
			count: unsuccessful.length,
			credits: unsuccessful.reduce((sum, run) => sum + run.credits, 0),
			runs: unsuccessful.slice(0, LISTED_RESULTS).map((run) => run.view),
		},
		unknownRuns: described.filter((run) => run.view.status === "unknown")
			.length,
		tasks: [...new Set(described.flatMap((run) => run.task ?? []))]
			.slice(0, LISTED_RESULTS)
			.map((id) => ({
				id,
				title: items.get(id)!.title,
				href: `/work/items/${encodeURIComponent(id)}`,
			})),
		files: [
			...new Map(
				described.flatMap((run) => [...(files.get(run.runId) ?? [])]),
			).values(),
		].slice(0, LISTED_RESULTS),
	};
}

/** Chat turns end inside their workspace; a workspace that fails reads unknown. */
async function readTurns(
	runtime: WorkspaceRuntimeRpc | undefined,
	organizationId: string,
	runs: Iterable<Run>,
) {
	const byWorkspace = new Map<string, string[]>();
	for (const run of runs) {
		if (!run.workspaceId) continue;
		const ids = byWorkspace.get(run.workspaceId);
		if (ids) ids.push(run.runId);
		else byWorkspace.set(run.workspaceId, [run.runId]);
	}
	if (!runtime) return [];
	const reads = [...byWorkspace].map(async ([workspaceId, turnIds]) => {
		try {
			const batches = [];
			for (let at = 0; at < turnIds.length; at += TURN_BATCH)
				batches.push(
					await runtime.readTurnOutcomes(
						{ organizationId, workspaceId },
						turnIds.slice(at, at + TURN_BATCH),
					),
				);
			return batches.flat();
		} catch (error) {
			console.error("[billing] weekly turn outcomes read failed", {
				exception: error instanceof Error ? error.name : typeof error,
			});
			return [];
		}
	});
	return (await Promise.all(reads)).flat();
}

export async function readWeeklyUsage(input: {
	db: DbClient;
	runtime: WorkspaceRuntimeRpc | undefined;
	organizationId: string;
	scope: WeeklyUsage["scope"];
	/** The caller's sign-in subject, as the billing records name people. */
	userId: string | null;
	week?: string;
	now?: Date;
}): Promise<WeeklyUsage> {
	const { db, organizationId } = input;
	const { admittedFrom, ...window } = usageWeek(
		input.week,
		input.now ?? new Date(),
	);
	const only = input.scope === "own" ? (input.userId ?? undefined) : undefined;
	if (input.scope === "own" && !only)
		throw new Error("An own-use read needs the member's identity");
	const query = { organizationId, from: window.from, to: window.to };
	const [credits, charges, members, tedis] = await Promise.all([
		listWeeklyCredits(db, { ...query, userId: only }),
		listWeeklyRunCharges(db, { ...query, userId: only, admittedFrom }),
		getMembersByOrganization(db, organizationId, { limit: 1_000 }),
		getTedisByOrganization(db, organizationId, { includeRetired: true }),
	]);
	const runs = runsOf(charges);
	const runIds = [...runs.keys()];
	const [outcomes, homeReplies, turns] = await Promise.all([
		listRunOutcomeRecords(db, organizationId, runIds),
		listHomeReplyRunIds(db, organizationId, runIds),
		readTurns(input.runtime, organizationId, runs.values()),
	]);
	const workItemIds = [
		...new Set(
			[...runs.values(), ...outcomes.attempts, ...outcomes.home].flatMap(
				(run) => run.workItemId ?? [],
			),
		),
	];
	const results = await listWeeklyRunResults(db, {
		...query,
		runIds,
		workItemIds,
	});
	return buildWeeklyUsage({
		scope: input.scope,
		window,
		userId: input.userId,
		credits,
		charges,
		outcomes,
		turns,
		homeReplies,
		results,
		people: new Map(
			members.flatMap((member) =>
				member.descopeUserId
					? [
							[
								member.descopeUserId,
								member.name?.trim() || member.email,
							] as const,
						]
					: [],
			),
		),
		tedis: new Map(tedis.map((tedi) => [tedi.id, tedi.name])),
	});
}
