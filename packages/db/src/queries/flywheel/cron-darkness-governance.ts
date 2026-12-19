import { resolveEnabledGovernedLearningCronNames } from "@tedix/api-contract/utils/governed-learning";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { booleanValue } from "../../core-store/dialect";
import { skillEntries, skillSchedules } from "../../schema/cognitive";
import { policyPacks } from "../../schema/control-plane";
import { tedis } from "../../schema/tedis";
import type { FleetCronExecutionRow } from "./cron-darkness-ledger";
import { COGNITIVE_SKILL_SLUGS } from "./cron-executions";

interface FleetCronGovernanceRow {
	tediId: string;
	policyPackDefinition: unknown;
	runtimeOverrides: unknown;
	skillSlug: string | null;
}

/** Batch-resolve policy and enabled skill schedules for participating tedis. */
export async function getEnabledGovernedLearningCronNamesByTedi(
	db: DbClient,
	rows: FleetCronExecutionRow[],
): Promise<Map<string, ReadonlySet<string>>> {
	const tediIds = [...new Set(rows.map((row) => row.tediId))];
	if (tediIds.length === 0) return new Map();
	// JSON columns stay raw TEXT for the governed-learning resolver.
	const governanceRows: FleetCronGovernanceRow[] = await db
		.select({
			tediId: sql<string>`${tedis.id}`.as("tediId"),
			runtimeOverrides: sql<unknown>`${tedis.runtimeOverrides}`.as(
				"runtimeOverrides",
			),
			policyPackDefinition: sql<unknown>`${policyPacks.definition}`.as(
				"policyPackDefinition",
			),
			skillSlug: sql<string | null>`${skillEntries.slug}`.as("skillSlug"),
		})
		.from(tedis)
		.leftJoin(
			policyPacks,
			and(
				eq(policyPacks.id, tedis.policyPackId),
				or(
					eq(policyPacks.organizationId, tedis.organizationId),
					eq(policyPacks.scope, "system"),
				),
			),
		)
		.leftJoin(
			skillSchedules,
			and(
				eq(skillSchedules.tediId, tedis.id),
				eq(skillSchedules.organizationId, tedis.organizationId),
				sql`${skillSchedules.enabled} = ${booleanValue(db, true)}`,
			),
		)
		.leftJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillSchedules.skillId),
				eq(skillEntries.organizationId, skillSchedules.organizationId),
				inArray(skillEntries.slug, [...COGNITIVE_SKILL_SLUGS]),
			),
		)
		.where(inArray(tedis.id, tediIds));
	const byTedi = new Map<string, FleetCronGovernanceRow[]>();
	for (const row of governanceRows) {
		const list = byTedi.get(row.tediId) ?? [];
		list.push(row);
		byTedi.set(row.tediId, list);
	}
	return new Map(
		[...byTedi].map(([tediId, tediRows]) => {
			const first = tediRows[0]!;
			return [
				tediId,
				resolveEnabledGovernedLearningCronNames({
					policyPackDefinition: first.policyPackDefinition,
					runtimeOverrides: first.runtimeOverrides,
					scheduledCronNames: tediRows.flatMap((row) => {
						if (!row.skillSlug) return [];
						return [
							row.skillSlug.replace(/^platform-/, "").replace(/-dogfood$/, ""),
						];
					}),
				}),
			] as const;
		}),
	);
}
