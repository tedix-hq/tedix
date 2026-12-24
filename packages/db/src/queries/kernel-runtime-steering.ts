import { and, eq } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import { kernelRuntimeEvents } from "../schema-pg/core";
import { readPartitionSteeringWithdrawals } from "./kernel-runtime-events/steering-partition-reads";

export function steeringWithdrawalEventId(
	organizationId: string,
	messageId: string,
): string {
	return `home:${organizationId}:steering-withdrawn:${messageId}`;
}

export async function listWithdrawnSteeringMessageIds(
	db: DbQueryClient,
	input: {
		organizationId: string;
		conversationId: string;
		messageIds: string[];
	},
): Promise<string[]> {
	if (!input.messageIds.length) return [];
	const { organizationId, conversationId } = input;
	const eventIds = [...new Set(input.messageIds)].map((id) =>
		steeringWithdrawalEventId(organizationId, id),
	);
	const stores = getLogStores(db);
	const [coreRows, ...partitionIds] = await Promise.all([
		(stores?.main ?? db)
			.select({ messageId: kernelRuntimeEvents.messageId })
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(kernelRuntimeEvents.organizationId, organizationId),
					eq(kernelRuntimeEvents.conversationId, conversationId),
					eq(kernelRuntimeEvents.kind, "message.progress"),
					anyIds(kernelRuntimeEvents.id, eventIds),
				),
			),
		...(stores?.partitions ?? []).map(({ db: partition }) =>
			readPartitionSteeringWithdrawals(
				partition,
				organizationId,
				conversationId,
				eventIds,
			),
		),
	]);
	return [
		...new Set([
			...coreRows.flatMap(({ messageId }) => (messageId ? [messageId] : [])),
			...partitionIds.flat(),
		]),
	];
}
