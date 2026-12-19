import type {
	GetRoutingModeResult,
	RoutingKindOutcome,
	RoutingOutcomeWindow,
} from "@tedix/api-contract/schemas/routing-mode";
import {
	summarizeWorkAttemptOutcomes,
	type WorkAttemptOutcomeSummaryRow,
} from "@tedix/db/queries/work-items/attempt-outcomes";
import {
	summarizeRoutingWindowOutcomes,
	type RoutingWindowCounts,
} from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { summarizeTaskLabels } from "@tedix/db/queries/work-items/task-label-report";
import type { BaseContext } from "../orpc";

const DAY = 86_400_000;

function kindWeek(
	row: WorkAttemptOutcomeSummaryRow | undefined,
): RoutingKindOutcome["thisWeek"] {
	return {
		attempts: row?.attempts ?? 0,
		verifiedRate: row ? row.verified / row.attempts : null,
		costPerSuccessUsd:
			row?.costPerSuccessMicros == null
				? null
				: row.costPerSuccessMicros / 1_000_000,
		roundsPerSuccess: row?.roundsPerSuccess ?? null,
		timePerSuccessMs: row?.timePerSuccessMs ?? null,
		personAskRate: row ? row.personAsks : null,
	};
}

/** This week against the week before, per kind of Work and tool, model and effort. */
async function outcomesByKind(
	context: BaseContext,
	organizationId: string,
	now: number,
): Promise<RoutingKindOutcome[]> {
	const viewerUserId =
		context.authType === "user" ? context.user?.sub : undefined;
	const week = (from: number, to: number) =>
		summarizeWorkAttemptOutcomes(context.db, {
			orgId: organizationId,
			viewerUserId,
			since: new Date(from).toISOString(),
			until: new Date(to).toISOString(),
			limit: 200,
		});
	const [current, previous] = await Promise.all([
		week(now - 7 * DAY, now),
		week(now - 14 * DAY, now - 7 * DAY),
	]);
	const key = (row: WorkAttemptOutcomeSummaryRow) =>
		JSON.stringify([row.workKind, row.tool, row.model, row.effort]);
	const before = new Map(previous.rows.map((row) => [key(row), row]));
	const seen = new Set<string>();
	const rows: RoutingKindOutcome[] = [];
	for (const row of [...current.rows, ...previous.rows]) {
		const id = key(row);
		if (seen.has(id)) continue;
		seen.add(id);
		const thisWeek = current.rows.find((other) => key(other) === id);
		rows.push({
			workKind: row.workKind,
			tool: row.tool,
			model: row.model,
			effort: row.effort,
			thisWeek: kindWeek(thisWeek),
			previousWeek: kindWeek(before.get(id)),
		});
	}
	return rows
		.toSorted(
			(a, b) =>
				a.workKind.localeCompare(b.workKind) ||
				b.thisWeek.attempts +
					b.previousWeek.attempts -
					(a.thisWeek.attempts + a.previousWeek.attempts),
		)
		.slice(0, 40);
}

export async function readRoutingOutcomes(
	context: BaseContext,
	organizationId: string,
	includeTaskLabels: boolean,
): Promise<GetRoutingModeResult["outcomes"]> {
	const now = Date.now();
	const viewerUserId =
		context.authType === "user" ? context.user?.sub : undefined;
	const [groups, byKind, taskLabels] = await Promise.all([
		summarizeRoutingWindowOutcomes(context.db, {
			orgId: organizationId,
			viewerUserId,
			now,
		}),
		outcomesByKind(context, organizationId, now),
		includeTaskLabels
			? summarizeTaskLabels(context.db, {
					orgId: organizationId,
					viewerUserId,
					now,
				})
			: undefined,
	]);
	// Spend per landed item, averaged over the groups whose spend is known.
	const costPerLanded = (rows: RoutingWindowCounts[]) => {
		let landed = 0;
		let micros = 0;
		for (const row of rows)
			if (row.costMicros !== null && row.landedItems > 0) {
				landed += row.landedItems;
				micros += row.costMicros;
			}
		return landed ? micros / 1_000_000 / landed : null;
	};
	const windows: RoutingOutcomeWindow[] = (
		[
			[7, groups.map((group) => group.days7)],
			[30, groups.map((group) => group.days30)],
		] as const
	).map(([days, rows]) => {
		const attempts = rows.reduce((total, row) => total + row.attempts, 0);
		const succeeded = rows.reduce((total, row) => total + row.succeeded, 0);
		return {
			days,
			attempts,
			succeeded,
			landedItems: rows.reduce((total, row) => total + row.landedItems, 0),
			successRate: attempts ? succeeded / attempts : null,
			costPerSuccessUsd: costPerLanded(rows),
		};
	});
	const week = windows.find((window) => window.days === 7);
	const month = windows.find((window) => window.days === 30);
	const compare = (
		recent: number | null | undefined,
		baseline: number | null | undefined,
		tolerance: number,
	) =>
		recent == null || baseline == null
			? "unknown"
			: recent > baseline * (1 + tolerance)
				? "up"
				: recent < baseline * (1 - tolerance)
					? "down"
					: "steady";
	const cost = compare(week?.costPerSuccessUsd, month?.costPerSuccessUsd, 0.1);
	const success = compare(week?.successRate, month?.successRate, 0.05);
	return {
		windows,
		trend: {
			costPerSuccess:
				cost === "up" ? "higher" : cost === "down" ? "lower" : cost,
			successRate:
				success === "up" ? "higher" : success === "down" ? "lower" : success,
		},
		agents: groups
			.filter((group) => group.days30.attempts > 0)
			.toSorted((a, b) => b.days30.attempts - a.days30.attempts)
			.slice(0, 12)
			.map((group) => ({
				executor: group.tool === "claude" ? "claude-code" : group.tool,
				model: group.model,
				attempts: group.days30.attempts,
				successRate: group.days30.succeeded / group.days30.attempts,
				costPerSuccessUsd: costPerLanded([group.days30]),
			})),
		byKind,
		...(taskLabels && { taskLabels }),
	};
}
