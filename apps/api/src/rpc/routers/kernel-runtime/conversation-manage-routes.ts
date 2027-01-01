import { changePersonChat } from "../../../services/asked-chat-management";
import { findAskedConversation } from "../../../services/asked-chat";
import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { HOME_MAIN_CONVERSATION_ID } from "../kernel/conversation-ids";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listKernelRuntimeRuns } from "@tedix/db/queries/kernel-run-reads";
import { auditActor } from "../../audit-helpers";
import {
	isActiveHomeRunStatus,
	nowIso,
	resolveOrganizationId,
} from "../kernel/runtime-shared";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import {
	observedLearningEventId,
	recordObservedLearningInteraction,
} from "../../../services/learning-interaction-recorder";
import { toJsonRecord } from "@tedix/db/utils/json";
import { deleteConversationHarnessSubjectTraceBundleArchives } from "../../../services/harness-subject-trace-bundle-archive";
import { purgeKernelConversation } from "@tedix/db/queries/kernel-conversations/purge";
import { cleanupExactKernelToolResults } from "../../../services/kernel-tool-result-retention";
import { clearConversationSessionPolicies } from "@tedix/db/queries/conversation-session-policies";
import { authed } from "./procedures";
import { cancelKernelRunCore } from "./kernel-run-cancel-steer";

export const renameConversationRoute = authed.renameConversation
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		const title = input.title.trim();
		const renamedAt = nowIso();
		const inChat = await changePersonChat(context, organizationId, {
			conversationId,
			change: { action: "rename", title },
		});
		// The event write-through updates an older Home chat.
		if (!inChat)
			await insertKernelRuntimeEvent(context, {
				id: [
					"home",
					organizationId,
					"event",
					"conversation.updated",
					conversationId,
					renamedAt,
				].join(":"),
				organizationId,
				kind: "conversation.updated",
				conversationId,
				payload: {
					conversation: {
						title,
					},
					title,
					source: "kernelRuntime.renameConversation",
				},
				createdAt: renamedAt,
			});
		await recordObservedLearningInteraction(context, {
			organizationId,
			clientEventId: await observedLearningEventId(
				"rename",
				conversationId,
				renamedAt,
			),
			eventKind: "manually_replaced",
			surface: "kernel",
			issueKey: "kernel-conversation-title",
			targetType: "conversation_title",
			targetId: conversationId,
			threadId: conversationId,
			metadata: {
				replacementChars: title.length,
			},
			occurredAt: renamedAt,
		});
		return {
			conversation: {
				id: conversationId,
				organizationId,
				title,
				status: "active" as const,
				channel: "home",
				lastMessageAt: renamedAt,
				messageCount: 0,
				createdAt: renamedAt,
				updatedAt: renamedAt,
			},
		};
	});

export const deleteConversationRoute = authed.deleteConversation
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		if (conversationId === HOME_MAIN_CONVERSATION_ID) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The org's main Home thread cannot be deleted",
			);
		}
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		const deletedAt = nowIso();
		await changePersonChat(context, organizationId, {
			conversationId,
			change: { action: "delete" },
		});

		// Snapshot before cancellation: canceling changes updatedAt and therefore
		// must not race an offset-paginated read. Every active parent cancel uses
		// the canonical cascade, which stamps durable abort intent, stops both the
		// primary and steering child runs, settles delegation Work attempts, and
		// aborts the in-flight KernelDO turn.
		const conversationRuns: KernelRuntimeRun[] = [];
		for (let offset = 0; ; offset += 100) {
			const page = await listKernelRuntimeRuns(context.db, {
				organizationId,
				conversationId,
				orderBy: "created",
				limit: 100,
				offset,
			});
			conversationRuns.push(...page);
			if (page.length < 100) break;
		}
		const activeRuns = conversationRuns.filter((run) =>
			isActiveHomeRunStatus(run.status),
		);
		for (const run of activeRuns) {
			await cancelKernelRunCore(context, {
				organizationId,
				homeRunId: run.id,
				reason: "Conversation permanently deleted by operator",
			});
		}

		const purged = await purgeKernelConversation(context.db, {
			organizationId,
			conversationId,
			deletedAt,
		});
		await clearConversationSessionPolicies(context.db, {
			organizationId,
			conversationId,
		});
		await cleanupExactKernelToolResults({
			db: context.db,
			bucket: context.env.TEDI_R2_BUCKET,
			rows: purged.evictedToolResults,
		});
		await deleteConversationHarnessSubjectTraceBundleArchives(
			context.env.TEDI_R2_BUCKET,
			organizationId,
			[conversationId],
		);

		// Preserve only a content-free compliance receipt outside the purged
		// conversation ledger. This proves who performed the destructive action
		// without retaining titles, messages, prompts, or model output.
		const actor = auditActor(context);
		await insertAuditEvent(context.db, {
			organizationId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			action: "kernel.conversation.deleted",
			resourceType: "kernel_conversation",
			resourceId: conversationId,
			metadata: toJsonRecord({
				...actor.actorMetadata,
				source: "kernelRuntime.deleteConversation",
				hardDeleted: true,
				canceledRunCount: activeRuns.length,
			}),
			ipAddress: context.headers.get("CF-Connecting-IP"),
			userAgent: context.headers.get("User-Agent"),
		});
		return {
			ok: true as const,
			conversationId,
			deletedAt,
			hardDeleted: true as const,
			canceledRunCount: activeRuns.length,
		};
	});

export const pinConversationRoute = authed.pinConversation
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		const pinnedAtIso = nowIso();
		const pinnedAt = input.pinned ? pinnedAtIso : null;
		const inChat = await changePersonChat(context, organizationId, {
			conversationId,
			change: { action: input.pinned ? "pin" : "unpin" },
		});
		// Event-sourced pin, org-durable + shared: reuses the SAME
		// `conversation.updated` event kind rename/delete write — a `pinned`
		// boolean payload sibling to `title`/`deletedAt` — so the projection
		// overlay rides the existing plumbing with no new query surface. Unlike
		// deletedAt this is clearable: `pinned: false` writes pinnedAt = null.
		if (!inChat)
			await insertKernelRuntimeEvent(context, {
				id: [
					"home",
					organizationId,
					"event",
					"conversation.updated",
					conversationId,
					input.pinned ? "pinned" : "unpinned",
					pinnedAtIso,
				].join(":"),
				organizationId,
				kind: "conversation.updated",
				conversationId,
				payload: {
					conversation: {
						pinned: input.pinned,
					},
					pinned: input.pinned,
					source: "kernelRuntime.pinConversation",
				},
				createdAt: pinnedAtIso,
			});
		return {
			conversation: {
				id: conversationId,
				organizationId,
				status: "active" as const,
				channel: "home",
				lastMessageAt: pinnedAtIso,
				messageCount: 0,
				pinnedAt,
				createdAt: pinnedAtIso,
				updatedAt: pinnedAtIso,
			},
		};
	});

export const archiveConversationRoute = authed.archiveConversation
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const conversationId = await findAskedConversation(context, {
			organizationId,
			conversationId: input.conversationId,
		});
		if (conversationId === HOME_MAIN_CONVERSATION_ID) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The org's main Home thread cannot be archived",
			);
		}
		await ensureHomeConversationAccess(context, {
			conversationId,
			organizationId,
			required: "edit",
		});
		const changedAt = nowIso();
		const inChat = await changePersonChat(context, organizationId, {
			conversationId,
			change: { action: input.archived ? "archive" : "restore" },
		});
		if (!inChat)
			await insertKernelRuntimeEvent(context, {
				id: [
					"home",
					organizationId,
					"event",
					"conversation.updated",
					conversationId,
					input.archived ? "archived" : "restored",
					changedAt,
				].join(":"),
				organizationId,
				kind: "conversation.updated",
				conversationId,
				payload: {
					conversation: { archived: input.archived },
					archived: input.archived,
					source: "kernelRuntime.archiveConversation",
				},
				createdAt: changedAt,
			});
		return {
			conversation: {
				id: conversationId,
				organizationId,
				status: input.archived ? ("archived" as const) : ("active" as const),
				channel: "home",
				lastMessageAt: changedAt,
				messageCount: 0,
				createdAt: changedAt,
				updatedAt: changedAt,
			},
		};
	});
