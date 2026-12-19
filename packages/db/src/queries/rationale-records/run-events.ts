import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../../schema/runtime-event-ledgers";

/** Count terminal tool events for one rationale episode's runtime run. */
export async function countRationaleRunToolEvents(
	db: DbClient,
	access: { tediId: string; orgId: string; runId: string },
): Promise<number> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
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
