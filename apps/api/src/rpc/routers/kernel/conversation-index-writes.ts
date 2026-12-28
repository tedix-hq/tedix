/**
 * Write-through for the Home conversation index. The event ledger remains the
 * source of truth. Projection failures never break the event write.
 */
import {
	type RecordKernelConversationMessageParams,
	recordKernelConversationArchived,
	recordKernelConversationDeleted,
	recordKernelConversationMessage,
	recordKernelConversationPinned,
	recordKernelConversationTitle,
} from "@tedix/db/queries/kernel-conversations/writes";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import type { BaseContext } from "../../orpc";
import {
	chatWorkspaceId,
	HOME_MAIN_CONVERSATION_ID,
	isEphemeralHomeConversation,
} from "./conversation-ids";
import { kernelConversationOriginFromPayload } from "./conversation-origin";
import {
	fallbackConversationTitle,
	KERNEL_AUTO_TITLE_SOURCE,
} from "./conversation-title-text";
import { errorMessage, nonNullRecord } from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

const MESSAGE_EVENT_KINDS = new Set(["message.received", "message.completed"]);

function titleFromEventPayload(
	payload: Record<string, unknown> | undefined,
): string | undefined {
	return (
		optionalString(nonNullRecord(payload?.conversation)?.title) ??
		optionalString(payload?.title)
	);
}

/**
 * Soft-delete marker on a `conversation.updated` payload. The permanent-delete
 * tombstone also uses this marker. Later events must not clear `deleted_at`.
 */
function deletedAtFromEventPayload(
	payload: Record<string, unknown> | undefined,
): string | undefined {
	return (
		optionalString(nonNullRecord(payload?.conversation)?.deletedAt) ??
		optionalString(payload?.deletedAt)
	);
}

/** `false` clears the pin; `undefined` leaves it unchanged. */
function pinnedFromEventPayload(
	payload: Record<string, unknown> | undefined,
): boolean | undefined {
	const nested = nonNullRecord(payload?.conversation)?.pinned;
	if (typeof nested === "boolean") return nested;
	return typeof payload?.pinned === "boolean" ? payload.pinned : undefined;
}

/** Clearable archive marker carried by `conversation.updated` events. */
function archivedFromEventPayload(
	payload: Record<string, unknown> | undefined,
): boolean | undefined {
	const nested = nonNullRecord(payload?.conversation)?.archived;
	if (typeof nested === "boolean") return nested;
	return typeof payload?.archived === "boolean" ? payload.archived : undefined;
}

function titleSourceFromEventPayload(
	payload: Record<string, unknown> | undefined,
): "autoTitle" | "rename" {
	return optionalString(payload?.source) === KERNEL_AUTO_TITLE_SOURCE
		? "autoTitle"
		: "rename";
}

/**
 * The conversation-index bump a `message.received` / `message.completed`
 * event produces, or `null` for every other kind. Pure: callers either apply
 * it through {@link applyKernelConversationEvent} or compose it into the
 * turn-ingress batch (`persistKernelTurnStart`). A run of a workspace chat has
 * no Home chat to bump.
 */
export function kernelConversationMessageParams(
	event: KernelRuntimeEvent,
): RecordKernelConversationMessageParams | null {
	if (
		!MESSAGE_EVENT_KINDS.has(event.kind) ||
		chatWorkspaceId(event.conversationId)
	)
		return null;
	const payload = nonNullRecord(event.payload);
	const channel = optionalString(payload?.channel) ?? null;
	// A first user message provisionally labels a topical Home chat in the
	// same statement as the recency/count bump. There is no title event, so
	// auto-titling can still run; a rename takes precedence over both titles.
	const provisionalTitle =
		event.kind === "message.received" &&
		optionalString(payload?.role) === "user" &&
		event.conversationId !== HOME_MAIN_CONVERSATION_ID &&
		!isEphemeralHomeConversation(event.conversationId)
			? fallbackConversationTitle(optionalString(payload?.content) ?? "")
			: null;
	return {
		organizationId: event.organizationId,
		conversationId: event.conversationId,
		channel,
		createdAt: event.createdAt,
		provisionalTitle,
		// Only turn ingress supplies an origin. An absent stamp leaves the
		// column unchanged.
		origin: kernelConversationOriginFromPayload(payload),
	};
}

/**
 * Apply at most one upsert for a message or conversation update. Ignore
 * unrelated events and log projection failures without throwing.
 */
export async function applyKernelConversationEvent(
	db: BaseContext["db"],
	event: KernelRuntimeEvent,
): Promise<void> {
	if (chatWorkspaceId(event.conversationId)) return;
	try {
		const message = kernelConversationMessageParams(event);
		if (message) {
			await recordKernelConversationMessage(db, message);
			return;
		}
		if (event.kind === "conversation.updated") {
			const payload = nonNullRecord(event.payload);
			const deletedAt = deletedAtFromEventPayload(payload);
			if (deletedAt) {
				await recordKernelConversationDeleted(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					deletedAt,
				});
				return;
			}
			const archived = archivedFromEventPayload(payload);
			if (archived !== undefined) {
				await recordKernelConversationArchived(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					archived,
				});
				return;
			}
			const pinned = pinnedFromEventPayload(payload);
			if (pinned !== undefined) {
				// Pinning only seeds last_message_at if the row does not exist.
				await recordKernelConversationPinned(db, {
					organizationId: event.organizationId,
					conversationId: event.conversationId,
					createdAt: event.createdAt,
					pinned,
				});
				return;
			}
			const title = titleFromEventPayload(payload);
			if (!title) return;
			const titleSource = titleSourceFromEventPayload(payload);
			await recordKernelConversationTitle(db, {
				organizationId: event.organizationId,
				conversationId: event.conversationId,
				createdAt: event.createdAt,
				title,
				titleSource,
			});
		}
	} catch (error) {
		console.warn("[kernelRuntime] conversation index write-through failed", {
			organizationId: event.organizationId,
			conversationId: event.conversationId,
			kind: event.kind,
			error: errorMessage(error),
		});
	}
}
