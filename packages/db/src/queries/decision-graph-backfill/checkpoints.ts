import { organizations } from "../../schema-pg/tables/access";
import { platformCronCheckpoints } from "../../schema-pg/tables/platform";
import { asc, eq, gt } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { advancePlatformCronCheckpoint } from "../platform-cron-executions/checkpoints";

const CHECKPOINT = "decision-graph-backfill:v1:";

export async function getDecisionGraphBackfillCheckpoint(
	db: DbQueryClient,
	key: string,
) {
	const checkpoints = platformCronCheckpoints;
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
	const orgs = organizations;
	const [row] = await db
		.select({ id: orgs.id })
		.from(orgs)
		.where(gt(orgs.id, afterId))
		.orderBy(asc(orgs.id))
		.limit(1);
	return row?.id ?? null;
}
