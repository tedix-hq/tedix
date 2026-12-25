import type { OrganizationMachineTediCall } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import type { readAgentScorecardActivity } from "@tedix/db/queries/work-items/agent-scorecard";
import type { GetAgentScorecardResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import type * as z from "zod";

type Activity = Awaited<ReturnType<typeof readAgentScorecardActivity>> & {
	/** Read from the organization store; empty for a project-scoped scorecard. */
	machineCalls: OrganizationMachineTediCall[];
};
type Row = z.infer<typeof GetAgentScorecardResultSchema>["tedis"][number];

const nonNegativeNumber = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0
		? value
		: null;

export function summarizeTediScorecard(activity: Activity, now: number) {
	const rows = new Map<string, Row & { finished: number; models: Set<string> }>(
		activity.agents.map((agent) => [
			agent.id,
			{
				id: agent.id,
				runner: agent.name || agent.fallbackName,
				started: 0,
				done: 0,
				finished: 0,
				failed: 0,
				models: new Set<string>(),
				durationMs: 0,
				costUsd: null,
				tokens: null,
			},
		]),
	);
	const add = (run: {
		tediId: string | null;
		status: string;
		startedAt: string | null;
		finishedAt: string | null;
	}) => {
		const row = run.tediId ? rows.get(run.tediId) : undefined;
		if (!row) return;
		row.started++;
		const done = run.status === "completed" || run.status === "done";
		const failed = run.status === "failed" || run.status === "expired";
		if (done) row.done++;
		if (failed) row.failed++;
		if (
			run.finishedAt ||
			done ||
			failed ||
			run.status === "canceled" ||
			run.status === "cancelled"
		)
			row.finished++;
		// A queued run has not used any time yet; only a finished run without a
		// start, or with unreadable times, makes the total unknown.
		if (row.durationMs === null || (!run.startedAt && !run.finishedAt)) return;
		const duration = run.startedAt
			? (run.finishedAt ? Date.parse(run.finishedAt) : now) -
				Date.parse(run.startedAt)
			: Number.NaN;
		row.durationMs =
			Number.isFinite(duration) && duration >= 0
				? row.durationMs + duration
				: null;
	};
	// A Home delegation represents its child once, even when several mirrors name it.
	const children = new Set<string>();
	for (const run of activity.homeRuns) {
		const key = `${run.tediId}:${run.childRunId ?? run.id}`;
		if (children.has(key)) continue;
		children.add(key);
		add({ ...run, startedAt: run.startedAt ?? run.createdAt });
	}
	activity.codeRuns.forEach(add);
	activity.machineCalls.forEach(add);
	const runOwners = new Map<string, string>();
	for (const run of activity.homeRuns)
		if (run.tediId) {
			runOwners.set(run.id, run.tediId);
			if (run.childRunId) runOwners.set(run.childRunId, run.tediId);
		}
	for (const run of activity.codeRuns) runOwners.set(run.id, run.tediId);
	const usageOwners = new Map(
		activity.usage.map((call) => [
			call.id,
			call.tediId ?? (call.runId ? runOwners.get(call.runId) : null),
		]),
	);
	const charged = new Set(
		activity.ledger.flatMap((charge) => (charge.id ? [charge.id] : [])),
	);
	const usage = [
		...activity.ledger.map((charge) => ({
			...charge,
			tediId:
				charge.tediId ??
				(charge.runId ? runOwners.get(charge.runId) : null) ??
				(charge.id ? usageOwners.get(charge.id) : null),
			known: nonNegativeNumber(charge.costUsd) !== null,
		})),
		...activity.usage
			.filter((call) => !charged.has(call.id))
			.map((call) => ({
				...call,
				tediId: call.tediId ?? (call.runId ? runOwners.get(call.runId) : null),
				known:
					call.quality === "ok" &&
					call.basis !== "unknown" &&
					nonNegativeNumber(call.costUsd) !== null,
			})),
	];
	const unknownCosts = new Set<string>();
	const unknownTokens = new Set<string>();
	for (const call of usage) {
		const row = call.tediId ? rows.get(call.tediId) : undefined;
		if (!row) continue;
		if (call.model) row.models.add(call.model);
		const tokens = nonNegativeNumber(call.tokens);
		if (tokens === null) unknownTokens.add(row.id);
		else row.tokens = (row.tokens ?? 0) + Math.round(tokens);
		const costUsd = nonNegativeNumber(call.costUsd);
		if (!call.known || costUsd === null) unknownCosts.add(row.id);
		else row.costUsd = (row.costUsd ?? 0) + costUsd;
	}
	for (const id of unknownTokens) rows.get(id)!.tokens = null;
	for (const id of unknownCosts) rows.get(id)!.costUsd = null;
	return [...rows.values()].map(({ models, ...row }) => ({
		...row,
		model: [...models].sort().join(", ") || null,
	}));
}
