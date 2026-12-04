import type { z } from "zod";
import type { ReportRunnerThroughputInputSchema } from "@tedix/api-contract/schemas/runner-throughput";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { runnerThroughput } from "../schema/runner-throughput";

export async function saveRunnerThroughput(
	db: DbQueryClient,
	organizationId: string,
	{
		machineName,
		sourceId,
		hours,
	}: z.infer<typeof ReportRunnerThroughputInputSchema>,
) {
	const table = coreTable(db, runnerThroughput);
	await db
		.insert(table)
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
				table.organizationId,
				table.machineName,
				table.hour,
				table.sourceId,
			],
			set: {
				revision: sql`excluded.revision`,
				snapshot: sql`excluded.snapshot`,
			},
			setWhere: lt(table.revision, sql`excluded.revision`),
		});
}

export function readRunnerThroughput(
	db: DbQueryClient,
	organizationId: string,
	machineName: string,
	since: Date,
	until: Date,
) {
	const table = coreTable(db, runnerThroughput);
	return db
		.select({ hour: table.hour, snapshot: table.snapshot })
		.from(table)
		.where(
			and(
				eq(table.organizationId, organizationId),
				eq(table.machineName, machineName),
				gte(table.hour, since),
				lt(table.hour, until),
			),
		)
		.orderBy(desc(table.hour));
}
