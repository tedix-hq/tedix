import { asc, eq, gt } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema/organizations";
import { platformCronCheckpoints } from "../../schema/platform-cron-executions";
import { advancePlatformCronCheckpoint } from "../platform-cron-executions/checkpoints";

const CHECKPOINT = "decision-graph-backfill:v1:";

export async function getDecisionGraphBackfillCheckpoint(
	db: DbQueryClient,
	key: string,
) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const [row] = await db
		.select()
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, CHECKPOINT + key))
		.limit(1);
	return row?.through ?? null;
}

/** Compare-and-set progress; a delayed duplicate tick cannot rewind a newer cursor. */
export async function advanceDecisionGraphBackfillCheckpoint(
	db: DbQueryClient,
	key: string,
	previous: string | null,
	next: string,
) {
	await advancePlatformCronCheckpoint(db, {
		scheduleId: CHECKPOINT + key,
		through: next,
		mode: "cas",
		previous,
	});
}

export async function nextDecisionGraphBackfillOrganization(
	db: DbQueryClient,
	afterId: string,
) {
	const orgs = coreTable(db, organizations);
	const [row] = await db
		.select({ id: orgs.id })
		.from(orgs)
		.where(gt(orgs.id, afterId))
		.orderBy(asc(orgs.id))
		.limit(1);
	return row?.id ?? null;
}
