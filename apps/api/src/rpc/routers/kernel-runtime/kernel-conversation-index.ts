import { readWorkspaceConversationProjection } from "../../../services/workspace-conversation-projection";
import type { BaseContext } from "../../orpc";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type {
	HomeRun,
	HomeRunSet,
} from "@tedix/api-contract/schemas/kernel-runs";
import { matchingChatSentence } from "@tedix/api-contract/utils/markdown-plain-text";
import { excludeWithdrawnSteering } from "../kernel/steering-history";
import { readPayloadText } from "./policy-normalization";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { type KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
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
	backfillKernelConversationOrigins,
	encodeKernelConversationCursor,
	parseKernelConversationCursor,
	selectKernelConversationIndexPage,
} from "../kernel/conversation-index-reads";
import { kernelConversationOriginOrHuman } from "@tedix/db/schema/kernel-conversations";
import { readChildRunStatusesForRunRows } from "../kernel/home-plan";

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

export function emptyKernelRunSet(input: {
	conversationId: string;
	organizationId: string;
}): HomeRunSet {
	return {
		activeRunIds: [],
		approvalMirrors: {},
		conversationId: input.conversationId,
		organizationId: input.organizationId,
		runs: [],
		updatedAt: null,
		metadata: {
			source: "kernelRuntime.readRunSet",
		},
	};
}

export function kernelConversationMatchesInput(
	conversation: Pick<
		HomeConversation,
		"id" | "title" | "channel" | "workspaceId"
	>,
	input: {
		channel?: string;
		search?: string;
		workspaceId?: string;
	},
): boolean {
	if (input.workspaceId && conversation.workspaceId !== input.workspaceId)
		return false;
	if (input.channel && conversation.channel !== input.channel) return false;
	if (input.search) {
		const q = input.search.toLowerCase();
		const title = conversation.title ?? "";
		return (
			conversation.id.toLowerCase().includes(q) ||
			title.toLowerCase().includes(q) ||
			(conversation.channel?.toLowerCase().includes(q) ?? false)
		);
	}
	return true;
}

export function isHomeMessageEvent(row: KernelRuntimeEvent): boolean {
	if (row.kind !== "message.received" && row.kind !== "message.completed") {
		return false;
	}
	// Kernel-internal inbox-wake prompts ("[System: N delegated task(s)
	// completed — summarize…]") are machinery, not operator conversation: the
	// wake either delivers its update as a normal assistant message or completes
	// as a quiet no-op. Surfacing the synthetic prompt renders a user-role
	// message that may never receive a reply — indistinguishable from a hang.
	if (row.kind === "message.received") {
		const payload = nonNullRecord(row.payload);
		const metadata = nonNullRecord(payload?.metadata);
		if (metadata?.dispatchMode === "kernel-inbox-wake") return false;
	}
	if (row.kind === "message.completed") {
		const payload = nonNullRecord(row.payload);
		const metadata = nonNullRecord(payload?.metadata);
		// Per-assignment completions drive the live coordination panel and event
		// ledger. The settled plan publishes one parent synthesis; surfacing every
		// branch as a separate chat answer makes Home look fragmented and forces
		// the operator to ask for reconciliation manually.
		if (metadata?.source === "kernelRuntime.planAssignmentCompletion") {
			return false;
		}
	}
	return true;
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
		list: {
			conversationId?: string;
			channel?: string;
			cursor?: string;
			search?: string;
			workspaceId?: string;
			includeArchived?: boolean;
			excludeAutomated?: boolean;
		};
	},
): Promise<{
	conversations: HomeConversation[];
	nextCursor: string | null;
}> {
	// A filtered list consumes index rows without emitting them; over-fetch so a
	// search/channel page is not starved by non-matching rows.
	const fetchLimit =
		input.list.search || input.list.channel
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
			? ((await readWorkspaceConversationProjection(context, exact))
					?.conversation ?? exact)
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
	const authorizedWorkspaceConversations = new Set<string>();
	for (const row of rows) {
		if (
			!row.workspaceId ||
			row.deletedAt ||
			isEphemeralHomeConversation(row.conversationId)
		)
			continue;
		if (!input.list.conversationId) {
			try {
				const current = await ensureHomeConversationAccess(context, {
					organizationId: input.organizationId,
					conversationId: row.conversationId,
					required: "read",
				});
				if (current?.workspaceId !== row.workspaceId || current.deletedAt)
					continue;
			} catch (error) {
				if (
					error instanceof Error &&
					"code" in error &&
					(error.code === "FORBIDDEN" || error.code === "NOT_FOUND")
				)
					continue;
				throw error;
			}
		}
		authorizedWorkspaceConversations.add(row.conversationId);
	}
	const recoveredOrigins = await backfillKernelConversationOrigins(
		context.db,
		input.organizationId,
		rows.filter(
			(row) =>
				!isEphemeralHomeConversation(row.conversationId) &&
				(!row.workspaceId ||
					authorizedWorkspaceConversations.has(row.conversationId)),
		),
	);
	const matches = new Map<string, string>();
	if (input.list.search) {
		for (let start = 0; start < rows.length; start += 50) {
			const conversationIds = rows
				.slice(start, start + 50)
				.filter(
					(row) =>
						!row.deletedAt &&
						!isEphemeralHomeConversation(row.conversationId) &&
						(!row.workspaceId ||
							authorizedWorkspaceConversations.has(row.conversationId)),
				)
				.map((row) => row.conversationId);
			if (!conversationIds.length) continue;
			const events = await listKernelRuntimeEvents(context.db, {
				organizationId: input.organizationId,
				kinds: ["message.received", "message.completed"],
				messageSearch: { conversationIds, query: input.list.search },
				order: "desc",
				limit: 500,
			});
			for (const event of events) {
				const id = event.conversationId;
				if (!id || matches.has(id) || !isHomeMessageEvent(event)) continue;
				const sentence = matchingChatSentence(
					event.delta ?? readPayloadText(nonNullRecord(event.payload)),
					input.list.search,
				);
				if (
					!sentence ||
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
				if (
					id !== selected?.conversationId &&
					!authorizedWorkspaceConversations.has(id)
				) {
					try {
						await ensureHomeConversationAccess(context, {
							organizationId: input.organizationId,
							conversationId: id,
							required: "read",
						});
					} catch (error) {
						if (
							error instanceof Error &&
							"code" in error &&
							(error.code === "FORBIDDEN" || error.code === "NOT_FOUND")
						)
							continue;
						throw error;
					}
				}
				matches.set(id, sentence);
			}
		}
	}
	const conversations: HomeConversation[] = [];
	let lastConsumed: (typeof rows)[number] | null = null;
	let stoppedEarly = false;
	for (const row of rows) {
		lastConsumed = row;
		if (
			row.workspaceId &&
			!authorizedWorkspaceConversations.has(row.conversationId)
		)
			continue;
		if (row.deletedAt || (row.archivedAt && !input.list.includeArchived))
			continue;
		const origin = kernelConversationOriginOrHuman(
			row.origin ?? recoveredOrigins.get(row.conversationId),
		);
		if (input.list.excludeAutomated && origin === "agent") continue;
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
			origin,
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
		if (match) conversation.match = match;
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
