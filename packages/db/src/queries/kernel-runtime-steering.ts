import { and, eq } from "drizzle-orm";
import { anyIds } from "../core-store/pg-sql";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import type { KernelRuntimeEvent } from "../schema/runtime-event-ledgers";
import { kernelRuntimeEvents } from "../schema-pg/tables/kernel";
import { archiveColumnFilter, readArchivedLogRows } from "../utils/log-store";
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
	const [coreRows, ...historicalIds] = await Promise.all([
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
		...(stores?.archives ?? []).map(async (source) =>
			(
				await readArchivedLogRows<KernelRuntimeEvent>(source, {
					table: "kernel_runtime_events",
					ownerId: organizationId,
					filters: {
						...archiveColumnFilter("id", eventIds),
						...archiveColumnFilter("conversation_id", conversationId),
						...archiveColumnFilter("kind", "message.progress"),
					},
				})
			).flatMap(({ messageId }) => (messageId ? [messageId] : [])),
		),
	]);
	return [
		...new Set([
			...coreRows.flatMap(({ messageId }) => (messageId ? [messageId] : [])),
			...historicalIds.flat(),
		]),
	];
}
