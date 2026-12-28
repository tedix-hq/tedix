import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { tediRuntimeEvents } from "../../schema-pg/tables/tedis";

/** Count terminal tool events for one rationale episode's runtime run. */
export async function countRationaleRunToolEvents(
	db: DbClient,
	access: { tediId: string; orgId: string; runId: string },
): Promise<number> {
	const rows = await db
		.select({ cnt: sql<number>`count(*)`.as("cnt") })
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.tediId, access.tediId),
				eq(tediRuntimeEvents.organizationId, access.orgId),
				eq(tediRuntimeEvents.runId, access.runId),
				inArray(tediRuntimeEvents.kind, ["tool.completed", "tool.failed"]),
			),
		);
	return Number(rows[0]?.cnt ?? 0);
}
