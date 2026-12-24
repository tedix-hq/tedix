import { and, eq, inArray } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { kernelRuntimeEvents } from "../../schema/runtime-event-ledgers";
import { chunkForBoundParams } from "../../utils/batch";

/** Read withdrawal markers retained in a D1 log partition. */
export async function readPartitionSteeringWithdrawals(
	db: DbQueryClient,
	organizationId: string,
	conversationId: string,
	eventIds: string[],
) {
	const withdrawn: string[] = [];
	for (const ids of chunkForBoundParams(eventIds, 50)) {
		const rows = await db
			.select({ messageId: kernelRuntimeEvents.messageId })
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(kernelRuntimeEvents.organizationId, organizationId),
					eq(kernelRuntimeEvents.conversationId, conversationId),
					eq(kernelRuntimeEvents.kind, "message.progress"),
					inArray(kernelRuntimeEvents.id, ids),
				),
			);
		withdrawn.push(
			...rows.flatMap(({ messageId }) => (messageId ? [messageId] : [])),
		);
	}
	return withdrawn;
}
