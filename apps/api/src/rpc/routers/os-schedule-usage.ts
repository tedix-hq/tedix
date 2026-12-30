import type { OsScheduleRow } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { sumRunCreditsByRun } from "@tedix/db/queries/billing/spending";
import { getMembersByAnyUserId } from "@tedix/db/queries/member-reads";
import { listScheduledRunProviderCosts } from "@tedix/db/queries/skill-runs/reports";
import type { BaseContext } from "../orpc";

export const RECENT_SCHEDULE_RUNS = 3;

export type ScheduleUsageSource = {
	personId?: string | null;
	runs: { id?: string | null; at: string | null }[];
};

export async function withScheduleUsage(
	context: BaseContext,
	organizationId: string,
	items: OsScheduleRow[],
	sources: ReadonlyMap<OsScheduleRow, ScheduleUsageSource>,
) {
	const values = [...sources.values()];
	const personIds = [
		...new Set(values.flatMap(({ personId }) => (personId ? [personId] : []))),
	];
	const runIds = [
		...new Set(
			values.flatMap(({ runs }) => runs.flatMap(({ id }) => (id ? [id] : []))),
		),
	];
	const skillRunIds = [...sources].flatMap(([row, source]) =>
		row.kind === "skill"
			? source.runs.flatMap(({ id }) => (id ? [id] : []))
			: [],
	);
	const [members, credits, providerCosts] = await Promise.all([
		getMembersByAnyUserId(context.db, organizationId, personIds),
		runIds.length
			? sumRunCreditsByRun(context.db, { organizationId, runIds })
			: new Map(),
		skillRunIds.length
			? listScheduledRunProviderCosts(context.db, organizationId, skillRunIds)
			: [],
	]);
	const providerById = new Map(
		providerCosts.map((row) => [row.runId, row.providerUsd]),
	);
	return items.map((item): OsScheduleRow => {
		const source = sources.get(item);
		if (!source) return item;
		const member = source.personId ? members.get(source.personId) : undefined;
		return {
			...item,
			usage: {
				runsFor:
					item.kind === "task" && !item.tediId
						? item.source
						: member?.kind === "human"
							? member.name || member.email || null
							: null,
				recentRuns: source.runs.map(({ id, at }) => {
					const charge = id ? credits.get(id) : undefined;
					const providerUsd =
						item.kind === "skill" && id ? providerById.get(id) : undefined;
					return {
						at,
						cost: charge
							? { credits: charge.credits }
							: providerUsd != null
								? { providerUsd }
								: null,
					};
				}),
			},
		};
	});
}
