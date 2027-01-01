import type { BaseContext } from "../../orpc";
import type {
	HomeConversation,
	ListHomeConversationsInput,
} from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import { searchPhraseMatcher } from "@tedix/api-contract/utils/search-words";
import { excludeWithdrawnSteering } from "../kernel/steering-history";
import { readPayloadText } from "../cognitive-runtime/runtime-event-cursors";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { listKernelRuntimeRuns } from "@tedix/db/queries/kernel-run-reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	errorMessage,
	nonNullRecord,
	shouldFailSoftHomeRunSetRead,
} from "../kernel/runtime-shared";
import { isEphemeralHomeConversation } from "../kernel/conversation-ids";
import {
	encodeKernelConversationCursor,
	parseKernelConversationCursor,
	selectKernelConversationIndexPage,
} from "../kernel/conversation-index-reads";
import { readChildRunStatusesForRunRows } from "../kernel/home-plan";
import {
	isHomeMessageEvent,
	kernelConversationMatchesInput,
} from "./kernel-conversation-filters";
import { readableConversationIds } from "./readable-conversations";

export async function readKernelRunRecordsForConversation(
	context: BaseContext,
	input: {
		conversationId: string;
		organizationId: string;
		limit?: number;
	},
): Promise<Map<string, HomeRun>> {
	let rows: KernelRuntimeRun[];
	try {
		rows = await listKernelRuntimeRuns(context.db, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			limit: input.limit ?? 100,
		});
	} catch (error) {
		if (shouldFailSoftHomeRunSetRead(error)) {
			console.warn("[kernelRuntime] message run-set enrichment failed", {
				organizationId: input.organizationId,
				conversationId: input.conversationId,
				error: errorMessage(error),
			});
			return new Map();
		}
		throw error;
	}
	const { childRunStatuses } = await readChildRunStatusesForRunRows(
		context,
		rows,
	);
	return new Map(
		rows.map((row) => [row.id, normalizeHomeRunRecord(row, childRunStatuses)]),
	);
}

/**
 * Serve a listConversations page from the durable `kernel_conversations`
 * projection: ORDER BY last_message_at DESC with a stable
 * `(last_message_at, conversation_id)` keyset cursor — no event window, so
 * busy orgs can no longer age topical chats out of the list.
 */
export async function listKernelConversationsFromIndex(
	context: BaseContext,
	input: {
		organizationId: string;
		limit: number;
		list: ListHomeConversationsInput;
	},
): Promise<{
	conversations: HomeConversation[];
	nextCursor: string | null;
}> {
	// A filtered list consumes index rows without emitting them; over-fetch so a
	// search/channel page is not starved by non-matching rows.
	const fetchLimit =
		input.list.search || input.list.channel || input.list.answerCreated
			? Math.min(input.limit * 5, 500)
			: input.limit;
	const exact = input.list.conversationId
		? await ensureHomeConversationAccess(context, {
				organizationId: input.organizationId,
				conversationId: input.list.conversationId,
				required: "read",
			})
		: undefined;
	const selected =
		exact &&
		(!input.list.workspaceId || exact.workspaceId === input.list.workspaceId) &&
		!exact.deletedAt
			? exact
			: undefined;
	const rows = input.list.conversationId
		? selected
			? [selected]
			: []
		: await selectKernelConversationIndexPage(context.db, {
				organizationId: input.organizationId,
				cursor: parseKernelConversationCursor(input.list.cursor),
				limit: fetchLimit,
				workspaceId: input.list.workspaceId,
				includeArchived: input.list.includeArchived,
				excludeAutomated: input.list.excludeAutomated,
			});
	// Without a search, chats outside a workspace are listed without this check.
	const checked = rows.filter(
		(row) =>
			!row.deletedAt &&
			!isEphemeralHomeConversation(row.conversationId) &&
			(row.workspaceId || input.list.search || input.list.answerCreated),
	);
	// An exact read was already checked above.
	const readable = input.list.conversationId
		? new Set(checked.map((row) => row.conversationId))
		: await readableConversationIds(context, {
				organizationId: input.organizationId,
				rows: checked,
			});
	const matches = new Map<
		string,
		{
			match: string;
			matchMessageId: string;
			matchCreatedAt: string;
			exact: boolean;
		}
	>();
	if (input.list.search || input.list.answerCreated) {
		const find = searchPhraseMatcher(input.list.search ?? "");
		for (let start = 0; start < rows.length; start += 50) {
			const conversationIds = rows
				.slice(start, start + 50)
				.filter((row) => readable.has(row.conversationId))
				.map((row) => row.conversationId);
			if (!conversationIds.length) continue;
			const events = await listKernelRuntimeEvents(context.db, {
				organizationId: input.organizationId,
				kinds: input.list.answerCreated
					? ["message.completed"]
					: ["message.received", "message.completed"],
				messageSearch: {
					conversationIds,
					query: input.list.search ?? "",
					...input.list.answerCreated,
				},
				order: "desc",
				limit: 500,
			});
			for (const event of events) {
				const id = event.conversationId;
				if (!id || matches.get(id)?.exact || !isHomeMessageEvent(event))
					continue;
				const sentence = matchingChatSentence(
					event.delta ?? readPayloadText(nonNullRecord(event.payload)),
					input.list.search ?? "",
				);
				if (
					!sentence ||
					(matches.has(id) && !find(sentence)?.exact) ||
					!(
						await excludeWithdrawnSteering(
							context.db,
							input.organizationId,
							id,
							[event],
						)
					).length
				)
					continue;
				matches.set(id, {
					match: sentence,
					matchMessageId: event.messageId ?? event.id,
					matchCreatedAt: event.createdAt,
					exact: Boolean(find(sentence)?.exact),
				});
			}
		}
	}
	const conversations: HomeConversation[] = [];
	let lastConsumed: (typeof rows)[number] | null = null;
	let stoppedEarly = false;
	for (const row of rows) {
		lastConsumed = row;
		if (
			(row.workspaceId || input.list.search || input.list.answerCreated) &&
			!readable.has(row.conversationId)
		)
			continue;
		if (row.deletedAt || (row.archivedAt && !input.list.includeArchived))
			continue;
		if (input.list.excludeAutomated && row.origin === "agent") continue;
		// Ephemeral CI-smoke conversations are operational noise — never surface
		// them in the operator sidebar / CLI list. They keep their event ledger.
		if (isEphemeralHomeConversation(row.conversationId)) continue;
		const conversation: HomeConversation = {
			id: row.conversationId,
			organizationId: input.organizationId,
			// The id-as-title fallback is the contract's "no title" signal — the
			// Tedix OS renders its own placeholder for a title equal to the id.
			title: row.title ?? row.conversationId,
			status: row.archivedAt ? "archived" : "active",
			channel: row.channel ?? "home",
			lastMessageAt: row.lastMessageAt,
			messageCount: row.messageCount,
			pinnedAt: row.pinnedAt ?? null,
			origin: row.origin,
			workspaceId: row.workspaceId ?? null,
			workpiece:
				row.workpieceKind && row.workpieceId
					? { kind: row.workpieceKind, id: row.workpieceId }
					: null,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			metadata: {
				source: "kernelRuntime.conversationIndex",
				...(row.titleSource
					? {
							titleSource: row.titleSource,
						}
					: {}),
			},
		};
		const match = matches.get(conversation.id);
		if (input.list.answerCreated && !match) continue;
		if (match) {
			const { exact: _, ...passage } = match;
			Object.assign(conversation, passage);
		}
		if (
			!kernelConversationMatchesInput(
				conversation,
				match ? { ...input.list, search: undefined } : input.list,
			)
		)
			continue;
		conversations.push(conversation);
		if (conversations.length >= input.limit) {
			stoppedEarly = true;
			break;
		}
	}
	// Index recency only selects candidates. The ledger has to confirm a newer
	// visible message; system traffic and withdrawn steering also bump recency.
	const olderHits = conversations.filter(
		({ matchCreatedAt, lastMessageAt }) =>
			matchCreatedAt && lastMessageAt && lastMessageAt > matchCreatedAt,
	);
	for (let start = 0; start < olderHits.length; start += 50) {
		const batch = olderHits.slice(start, start + 50);
		const hits = new Map(batch.map((hit) => [hit.id, hit]));
		const events = await listKernelRuntimeEvents(context.db, {
			organizationId: input.organizationId,
			kinds: ["message.received", "message.completed"],
			messageSearch: {
				conversationIds: [...hits.keys()],
				query: "",
				createdFrom: batch.map((hit) => hit.matchCreatedAt!).sort()[0],
			},
			order: "desc",
			limit: 500,
		});
		for (const event of events) {
			const hit = hits.get(event.conversationId);
			const messageId = event.messageId ?? event.id;
			if (
				!hit?.matchCreatedAt ||
				hit.newerMessageId ||
				event.createdAt <= hit.matchCreatedAt ||
				messageId === hit.matchMessageId ||
				!isHomeMessageEvent(event) ||
				!(event.delta ?? readPayloadText(nonNullRecord(event.payload)))?.trim()
			)
				continue;
			if (
				(
					await excludeWithdrawnSteering(
						context.db,
						input.organizationId,
						hit.id,
						[event],
					)
				).length
			)
				hit.newerMessageId = messageId;
		}
	}
	const mayHaveMore =
		!input.list.conversationId && (stoppedEarly || rows.length === fetchLimit);
	return {
		conversations,
		nextCursor:
			mayHaveMore && lastConsumed
				? encodeKernelConversationCursor(lastConsumed)
				: null,
	};
}
