/**
 * Kernel — runtime event row helpers: normalize `kernel_runtime_events` rows,
 * build the persistable row for an event input, and check conversation access.
 * This module must NOT import kernel-runtime.ts (the router imports it; a value
 * import back would create a cycle).
 */

import type { KernelRuntimeEvent } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	buildKernelRuntimeEvent,
	homeRuntimeEventId,
} from "@tedix/api-contract/utils/runtime-events";
import {
	type KernelRuntimeEvent as KernelRuntimeEventRow,
	type NewKernelRuntimeEvent,
} from "@tedix/db/schema/runtime-event-ledgers";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { getKernelConversation } from "@tedix/db/queries/kernel-conversations/reads";
import { hasKernelRunInConversation } from "@tedix/db/queries/kernel-run-reads";
import {
	requireWorkspaceCollaboratorAccess,
	type WorkspaceCollaboratorContext,
} from "../../../services/workspace-collaborator-access";
import { toJsonRecord } from "@tedix/db/utils/json";
import { chatWorkspaceId } from "./conversation-ids";
import {
	type KernelConversationAccessLevel,
	resolveKernelConversationAccess,
} from "../../../kernel/conversation-access";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { auditActor } from "../../audit-helpers";
import {
	KERNEL_CONVERSATION_ORIGIN_PAYLOAD_KEY,
	kernelConversationOriginFromPayload,
	resolveKernelConversationOrigin,
} from "./conversation-origin";
import { nonNullRecord, nowIso } from "./runtime-shared";
import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";

export function normalizeRuntime(row: KernelRuntimeEventRow) {
	return {
		backend: row.runtimeBackend,
		externalId: row.runtimeExternalId ?? undefined,
		externalUrl: row.runtimeExternalUrl ?? undefined,
		metadata: nonNullRecord(row.runtimeMetadata),
	};
}

export function normalizeHomeEvent(
	row: KernelRuntimeEventRow,
): KernelRuntimeEvent {
	return {
		id: row.id,
		organizationId: row.organizationId,
		kind: row.kind,
		conversationId: row.conversationId,
		runId: row.runId ?? undefined,
		messageId: row.messageId ?? undefined,
		causeEventId: row.causeEventId ?? undefined,
		delegatedTediId: row.delegatedTediId ?? undefined,
		childRunId: row.childRunId ?? undefined,
		sequence: row.sequence ?? undefined,
		delta: row.delta ?? undefined,
		payload: nonNullRecord(row.payload),
		runtime: normalizeRuntime(row),
		createdAt: row.createdAt,
	};
}

type ConversationAccessContext = WorkspaceCollaboratorContext &
	Pick<
		BaseContext,
		| "chatPerson"
		| "descopeUserId"
		| "externalAgentPrincipalId"
		| "gatewayEndUserId"
	>;

async function requireChatInWorkspace(
	context: ConversationAccessContext,
	input: { organizationId: string },
	workspaceId: string,
): Promise<void> {
	const { workspace } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
		{ collaborators: false },
	);
	if (workspace.organizationId !== input.organizationId)
		throw createError(ErrorCodes.NOT_FOUND, "Workspace conversation not found");
}

/**
 * A chat in a workspace follows that workspace's rules. A coding agent with
 * its own identity reaches only the chats it asked in, and only while the
 * person it asked for may still chat there.
 */
async function ensureWorkspaceChatAccess(
	context: ConversationAccessContext,
	input: { conversationId: string; organizationId: string },
	workspaceId: string,
): Promise<void> {
	const agentId = context.externalAgentPrincipalId;
	const personId =
		context.chatPerson?.personId ??
		(agentId ? context.gatewayEndUserId : undefined);
	if (!agentId && !context.chatPerson)
		return requireChatInWorkspace(context, input, workspaceId);
	const [access, asked] = await Promise.all([
		resolveKernelConversationAccess(context.db, {
			...input,
			descopeUserId: personId,
			required: "edit",
		}),
		context.chatPerson ||
			hasKernelRunInConversation(context.db, {
				...input,
				askedByAgentId: agentId,
			}),
	]);
	if (!access.allowed || !asked)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"You don't have access to this chat",
		);
}

export async function ensureHomeConversationAccess(
	context: ConversationAccessContext,
	input: {
		conversationId: string;
		organizationId: string;
		required: KernelConversationAccessLevel;
	},
): Promise<Awaited<ReturnType<typeof getKernelConversation>>> {
	const chatWorkspace = chatWorkspaceId(input.conversationId);
	if (chatWorkspace) {
		await ensureWorkspaceChatAccess(context, input, chatWorkspace);
		return getKernelConversation(context.db, input);
	}
	const decision = await resolveKernelConversationAccess(context.db, {
		conversationId: input.conversationId,
		descopeUserId: context.descopeUserId ?? context.user?.sub ?? null,
		organizationId: input.organizationId,
		required: input.required,
	});
	if (decision.allowed) {
		const conversation = await getKernelConversation(context.db, input);
		if (conversation?.workspaceId)
			await requireChatInWorkspace(context, input, conversation.workspaceId);
		return conversation;
	}
	throw createError(
		ErrorCodes.FORBIDDEN,
		`Access denied to Home conversation ${input.conversationId}`,
	);
}

/**
 * Shared deterministic message-id for the async-completion assistant message
 * written by recordHomeDelegationCompletionMessage and pointed to by the
 * terminal reconcile outputMessageId. Single source of truth — do not inline.
 */
export function asyncCompletionAssistantMessageId(homeRunId: string): string {
	return `${homeRunId}:async-completion:assistant`;
}

/**
 * Stamp `payload.origin` on the turn-ingress event so the conversation index
 * can record who started the conversation.
 *
 * Done HERE, at the single event choke point, rather than in each emitter:
 * every `message.received` write in the kernel goes through
 * `insertKernelRuntimeEvent` under a real request context
 * (`kernelRuntime.enqueueMessage`, `startKernelTurn`, `retryRun`, `steerRun`),
 * so one stamp covers all four and any fifth that appears later.
 *
 * Two deliberate restrictions:
 * - Only `message.received` with `role: "user"` — the turn INGRESS, the one
 *   event whose request context is the originating caller. Assistant/tool
 *   events are written from settle paths and Durable Object contexts whose
 *   `authType` says nothing about who asked, and stamping them would let a
 *   completion overwrite the ingress classification.
 * - An explicit origin wins except for a verified browser agent seat, whose
 *   membership determines its origin.
 */
function stampConversationOrigin(
	context: BaseContext,
	kind: NewKernelRuntimeEvent["kind"],
	payload: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (kind !== "message.received") return payload;
	if (!payload || payload.role !== "user") return payload;
	if (!context.browserAgentSeat && kernelConversationOriginFromPayload(payload))
		return payload;
	return {
		...payload,
		[KERNEL_CONVERSATION_ORIGIN_PAYLOAD_KEY]:
			resolveKernelConversationOrigin(context),
	};
}

export type KernelRuntimeEventInsertInput = {
	id?: string;
	organizationId: string;
	kind: NewKernelRuntimeEvent["kind"];
	conversationId: string;
	runId?: string;
	messageId?: string;
	causeEventId?: string | null;
	delegatedTediId?: string;
	childRunId?: string;
	sequence?: number;
	delta?: string;
	payload?: Record<string, unknown>;
	runtimeMetadata?: Record<string, unknown>;
	createdAt?: string;
};

export async function existingRunStartedCause(
	context: BaseContext,
	input: {
		organizationId: string;
		conversationId: string;
		runId: string;
		messageId: string;
	},
): Promise<string | null | undefined> {
	const id = homeRuntimeEventId({
		organizationId: input.organizationId,
		kind: "run.started",
		conversationId: input.conversationId,
		runId: input.runId,
		messageId: input.messageId,
	});
	const [row] = await listKernelRuntimeEvents(context.db, {
		organizationId: input.organizationId,
		id,
		limit: 1,
	});
	if (!row) return undefined;
	if (
		row.organizationId !== input.organizationId ||
		row.conversationId !== input.conversationId ||
		row.runId !== input.runId ||
		row.kind !== "run.started" ||
		row.messageId !== input.messageId
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"Existing kernel run start identity conflicts with replay",
		);
	return row.causeEventId;
}

/** The persistable row for one kernel runtime event input. */
export function buildKernelRuntimeEventRow(
	context: BaseContext,
	input: KernelRuntimeEventInsertInput,
): NewKernelRuntimeEvent {
	const createdAt = input.createdAt ?? nowIso();
	let payload = stampConversationOrigin(context, input.kind, input.payload);
	if (input.kind === "message.received" && payload?.role === "user") {
		const actor = auditActor(context);
		payload = {
			...payload,
			author: {
				id: actor.actorId,
				type: actor.actorType,
				...actor.actorMetadata,
			},
		};
	}
	const event = buildKernelRuntimeEvent({
		id: input.id,
		organizationId: input.organizationId,
		kind: input.kind,
		conversationId: input.conversationId,
		runId: input.runId,
		messageId: input.messageId,
		causeEventId: input.causeEventId,
		delegatedTediId: input.delegatedTediId,
		childRunId: input.childRunId,
		sequence: input.sequence,
		delta: input.delta,
		payload,
		runtimeBackend: KERNEL_RUNTIME_BACKEND,
		runtimeExternalId: input.runId,
		runtimeMetadata: input.runtimeMetadata,
		createdAt,
	});
	return {
		id: event.id,
		organizationId: event.organizationId,
		kind: event.kind,
		conversationId: event.conversationId,
		runId: event.runId,
		messageId: event.messageId,
		causeEventId: event.causeEventId,
		delegatedTediId: event.delegatedTediId,
		childRunId: event.childRunId,
		sequence: event.sequence,
		delta: event.delta,
		payload:
			event.payload === undefined ? undefined : toJsonRecord(event.payload),
		runtimeBackend: event.runtime?.backend ?? KERNEL_RUNTIME_BACKEND,
		runtimeExternalId: event.runtime?.externalId,
		runtimeMetadata:
			event.runtime?.metadata === undefined
				? undefined
				: toJsonRecord(event.runtime.metadata),
		createdAt: event.createdAt,
	};
}
