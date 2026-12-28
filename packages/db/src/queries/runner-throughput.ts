import type { z } from "zod";
import type { ReportRunnerThroughputInputSchema } from "@tedix/api-contract/schemas/runner-throughput";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { runnerThroughput } from "../schema-pg/tables/external-agents";

export async function saveRunnerThroughput(
	db: DbQueryClient,
	organizationId: string,
	{
		machineName,
		sourceId,
		hours,
	}: z.infer<typeof ReportRunnerThroughputInputSchema>,
) {
	await db
		.insert(runnerThroughput)
		.values(
			hours.map(({ hour, revision, ...snapshot }) => ({
				organizationId,
				machineName,
				sourceId,
				hour: new Date(hour),
				revision,
				snapshot,
			})),
		)
		.onConflictDoUpdate({
			target: [
				runnerThroughput.organizationId,
				runnerThroughput.machineName,
				runnerThroughput.hour,
				runnerThroughput.sourceId,
			],
			set: {
				revision: sql`excluded.revision`,
				snapshot: sql`excluded.snapshot`,
			},
			setWhere: lt(runnerThroughput.revision, sql`excluded.revision`),
		});
}

export function readRunnerThroughput(
	db: DbQueryClient,
	organizationId: string,
	machineName: string,
	since: Date,
	until: Date,
) {
	return db
		.select({
			hour: runnerThroughput.hour,
			snapshot: runnerThroughput.snapshot,
		})
		.from(runnerThroughput)
		.where(
			and(
				eq(runnerThroughput.organizationId, organizationId),
				eq(runnerThroughput.machineName, machineName),
				gte(runnerThroughput.hour, since),
				lt(runnerThroughput.hour, until),
			),
		)
		.orderBy(desc(runnerThroughput.hour));
}
