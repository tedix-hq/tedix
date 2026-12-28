import { and, desc, eq, or, sql } from "drizzle-orm";
import { jsonRead, jsonType } from "../../core-store/pg-sql";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import type { TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import {
	KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	type KernelRuntimeEvent,
} from "../../schema/runtime-event-ledgers";
import { kernelRuntimeEvents } from "../../schema-pg/tables/kernel";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	compareCreatedAtId,
	compareLogText,
	archiveColumnFilter,
	mergeLogStoreRows,
	overlappingLogPartitions,
	readArchivedLogRows,
	readLogStores,
	storedTimeMs,
} from "../../utils/log-store";
import {
	findLogArchiveRow,
	type LogArchiveSource,
} from "../../utils/log-archive";
import { readLogPartitionUnlessMissed } from "../log-partitions";
import {
	getPartitionKernelRuntimeEventById,
	readPartitionAssistantReply,
} from "./partition-reads";

export async function getKernelRuntimeEventById(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
): Promise<KernelRuntimeEvent | undefined> {
	const { organizationId } = normalizeTenantScope(tenantScope);
	const main = getLogStores(db)?.main;
	const pages = await readLogStores(db, async (store) => {
		const row =
			store === main
				? await getKernelRuntimeEventById(store, tenantScope, id)
				: await getPartitionKernelRuntimeEventById(store, organizationId, id);
		return row ? [row] : [];
	});
	if (pages)
		return (
			mergeLogStoreRows(pages, { limit: 1 })[0] ??
			(await findLogArchiveRow<KernelRuntimeEvent>(
				getLogStores(db)?.archives ?? [],
				{ table: "kernel_runtime_events", ownerId: organizationId },
				(row) => row.id === id,
				{ id: { in: [id] } },
			))
		);
	const [row] = await db
		.select()
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, organizationId),
				eq(kernelRuntimeEvents.id, id),
			),
		)
		.limit(1);
	return row;
}

type AssistantReplyLookup = {
	organizationId: string;
	conversationId: string;
	runId: string;
	messageId: string;
	/** Ignore replies created before this time, such as a prior attempt's. */
	notBefore: string;
	/** Home delivery needs any qualifying receipt, even if logs hold a later one. */
	selection?: "latest" | "prefer-main";
};

export async function findKernelRunAssistantReply(
	db: DbQueryClient,
	input: AssistantReplyLookup,
): Promise<{ id: string; createdAt: string } | undefined> {
	const notBefore = Date.parse(input.notBefore);
	if (!Number.isFinite(notBefore)) return undefined;
	const cutoff = new Date(notBefore).toISOString();
	const stores = getLogStores(db);
	if (!stores) return readAssistantReply(db, input, cutoff);
	// Kernel events are written to main. Only retention copies them to logs,
	// and its exclusive UTC-day cutoff cannot reach a reply inside this window.
	if (notBefore >= Date.now() - KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS * 86_400_000)
		return readAssistantReply(stores.main, input, cutoff);
	const preferMain = input.selection === "prefer-main";
	if (preferMain) {
		const receipt = await readAssistantReply(stores.main, input, cutoff);
		if (receipt) return receipt;
	}
	const logs = await overlappingLogPartitions(stores.partitions, {
		from: cutoff,
		cachedRangesOnly: true,
	});
	const lookup = [
		"assistant-reply",
		input.organizationId,
		input.runId,
		input.conversationId,
		input.messageId,
		cutoff,
	].join("\n");
	const pages = await Promise.all([
		...(preferMain ? [] : [readAssistantReply(stores.main, input, cutoff)]),
		// A request can wait on a missing reply for weeks; ask each sealed
		// partition once instead of waking it on every poll.
		...logs.map((store) =>
			readLogPartitionUnlessMissed(store, lookup, () =>
				readPartitionAssistantReply(store, input, cutoff),
			),
		),
		...(stores.archives ?? []).map((source) =>
			readArchivedAssistantReply(source, input, notBefore),
		),
	]).then((rows) => rows.map((row) => (row ? [row] : [])));
	return mergeLogStoreRows(pages, {
		compare: compareCreatedAtId("desc", compareLogText),
		limit: 1,
	})[0];
}

async function readArchivedAssistantReply(
	source: LogArchiveSource,
	input: AssistantReplyLookup,
	notBefore: number,
) {
	const [row] = await readArchivedLogRows<KernelRuntimeEvent>(
		source,
		{
			table: "kernel_runtime_events",
			ownerId: input.organizationId,
			// Stored times can lack a zone, so compare text by day only.
			from: new Date(notBefore).toISOString().slice(0, 10),
			order: "desc",
			limit: 1,
			filters: {
				...archiveColumnFilter("run_id", input.runId),
				...archiveColumnFilter("conversation_id", input.conversationId),
				...archiveColumnFilter("kind", "message.completed"),
			},
		},
		(row) =>
			row.messageId === input.messageId &&
			row.payload?.role === "assistant" &&
			typeof row.payload.content === "string" &&
			/[^ \t\n\r]/.test(row.payload.content) &&
			storedTimeMs(row.createdAt) >= notBefore,
	);
	return row && { id: row.id, createdAt: row.createdAt };
}

async function readAssistantReply(
	db: DbQueryClient,
	input: AssistantReplyLookup,
	cutoff: string,
) {
	const { id, createdAt, organizationId, runId, conversationId, messageId } =
		kernelRuntimeEvents;
	const scope = and(
		eq(organizationId, input.organizationId),
		eq(runId, input.runId),
		eq(conversationId, input.conversationId),
		eq(messageId, input.messageId),
	);
	// Keep the event cursor's text ordering for legacy timestamps and ties.
	const { kind, payload } = kernelRuntimeEvents;
	const content = jsonRead(payload, ["content"]);
	const [row] = await db
		.select({ id, createdAt })
		.from(kernelRuntimeEvents)
		.where(
			and(
				scope,
				sql`${kind} = 'message.completed'`,
				sql`CASE WHEN pg_input_is_valid(${createdAt}, 'timestamptz') THEN ${createdAt}::timestamptz END >= ${cutoff}::timestamptz`,
				sql`${jsonRead(payload, ["role"])} = 'assistant'`,
				sql`${jsonType(payload, ["content"])} = 'string'`,
				sql`btrim(${content}, chr(32) || chr(9) || chr(10) || chr(13)) <> ''`,
			),
		)
		.orderBy(desc(createdAt), desc(sql`${id} collate "C"`))
		.limit(1);
	return row;
}

/** Count first-settlement events and title-bearing conversation updates only. */
export async function countKernelConversationTitleGuardEvents(
	db: DbQueryClient,
	input: {
		organizationId: string;
		conversationId: string;
	} & TenantScope,
): Promise<Map<TediRuntimeEventKind, number>> {
	input = { ...input, ...normalizeTenantScope(input) };
	const rows = await db
		.select({
			kind: kernelRuntimeEvents.kind,
			count: sql<number>`count(*)`,
		})
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, input.organizationId),
				eq(kernelRuntimeEvents.conversationId, input.conversationId),
				or(
					eq(kernelRuntimeEvents.kind, "message.completed"),
					and(
						eq(kernelRuntimeEvents.kind, "conversation.updated"),
						sql`(${jsonRead(kernelRuntimeEvents.payload, ["conversation", "title"])} IS NOT NULL OR ${jsonRead(kernelRuntimeEvents.payload, ["title"])} IS NOT NULL)`,
					),
				),
			),
		)
		.groupBy(kernelRuntimeEvents.kind);
	return new Map(rows.map((row) => [row.kind, Number(row.count) || 0]));
}
