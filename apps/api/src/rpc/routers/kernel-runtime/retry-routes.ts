import { createRouterClient, ORPCError } from "@orpc/server";
import { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import { isHomeRouteRetryable } from "@tedix/api-contract/utils/home-route-retry";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { nonNullRecord, resolveOrganizationId } from "../kernel/runtime-shared";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	observedLearningEventId,
	recordObservedLearningInteraction,
} from "../../../services/learning-interaction-recorder";
import { authed } from "./policy-normalization";
import { retryKernelRunCore } from "./kernel-run-retry";
import {
	retryDelegationWorkItem,
	resolveDelegationRecoveryBinding,
} from "./delegation-retry";

export const retryRunRoute = authed.retryRun
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const existingRun = await getKernelRuntimeRun(context.db, {
			id: input.runId,
			organizationId,
		});
		if (!existingRun) {
			throw createError(ErrorCodes.NOT_FOUND, "Home run not found");
		}
		if (
			context.authType === "user" &&
			!userHoldsPermission(context, "tedis:update")
		) {
			const saved = nonNullRecord(
				nonNullRecord(existingRun.metadata)?.redriveInput,
			);
			const userId = context.descopeUserId ?? context.user?.sub;
			if (
				!userId ||
				saved?.descopeUserId !== userId ||
				!isHomeRouteRetryable(existingRun)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Members may retry only their own dropped Home routing turn",
				);
			}
		}
		await ensureHomeConversationAccess(context, {
			conversationId: existingRun.conversationId,
			organizationId,
			required: "edit",
		});
		const result = await (async () => {
			if (!isHomeRouteRetryable(existingRun))
				return retryKernelRunCore(context, {
					organizationId,
					run: existingRun,
				});
			const metadata = nonNullRecord(existingRun.metadata);
			const saved = nonNullRecord(metadata?.redriveInput)!;
			const runtime = nonNullRecord(existingRun.runtimeMetadata);
			// Re-enter normal ingress under today's caller, catalog and policy.
			// Never reuse a saved user identity, approval or session allowlist.
			const replay = EnqueueHomeMessageInputSchema.parse({
				content: saved.content,
				attachments: saved.attachments,
				modelRef: saved.modelRef,
				executionPolicy: saved.executionPolicy,
				organizationId,
				conversationId: existingRun.conversationId,
				idempotencyKey: `route-retry:${existingRun.id}`,
				metadata: { retriedFromRunId: existingRun.id },
			});
			const { enqueueMessageRoute } = await import("./message-enqueue");
			const enqueue = createRouterClient(enqueueMessageRoute, { context });
			const queued = await enqueue(replay).catch(async (error: unknown) => {
				if (!(error instanceof ORPCError) || error.code !== "CONFLICT")
					throw error;
				const concurrent = await getKernelRuntimeRun(context.db, {
					id: replay.idempotencyKey!,
					organizationId,
				});
				if (
					!concurrent ||
					nonNullRecord(concurrent.runtimeMetadata)?.retriedFromRunId !==
						existingRun.id
				)
					throw error;
				return { run: normalizeHomeRunRecord(concurrent) };
			});
			return { run: queued.run, newRunId: queued.run.id };
		})();
		await recordObservedLearningInteraction(context, {
			organizationId,
			clientEventId: await observedLearningEventId(
				"kernel-retry",
				result.run.id,
			),
			eventKind: "retried",
			surface: "kernel",
			issueKey: "kernel-run-retry",
			targetType: "kernel_run",
			targetId: existingRun.id,
			threadId: existingRun.conversationId,
			runId: result.run.id,
			metadata: {
				retriedFromRunId: existingRun.id,
			},
		});
		return result;
	});

export const retryDelegationRoute = authed.retryDelegation
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		// Gate operator authority on the Work Item's originating Home
		// conversation BEFORE re-dispatch. retryDelegationWorkItem re-loads
		// and re-validates the item itself; this guard only proves edit access.
		const workItem = await getWorkItemById(context.db, input.workItemId);
		if (!workItem || workItem.orgId !== organizationId) {
			throw createError(
				ErrorCodes.NOT_FOUND,
				`Work item ${input.workItemId} not found`,
			);
		}
		if (workItem.sourceSessionKey)
			await ensureHomeConversationAccess(context, {
				conversationId: workItem.sourceSessionKey,
				organizationId,
				required: "edit",
			});
		const binding = await resolveDelegationRecoveryBinding(context, {
			organizationId,
			workItemId: input.workItemId,
		});
		if (binding.workItem.sourceSessionKey !== workItem.sourceSessionKey)
			throw createError(
				ErrorCodes.CONFLICT,
				"Work origin changed during recovery authorization",
			);
		if (!workItem.sourceSessionKey) {
			if (!binding.canonicalReuse)
				throw createError(
					ErrorCodes.NOT_FOUND,
					`Work item ${input.workItemId} has no source Home conversation to gate against`,
				);
			await ensureHomeConversationAccess(context, {
				conversationId: binding.homeRun.conversationId,
				organizationId,
				required: "edit",
			});
		}
		const result = await retryDelegationWorkItem(context, {
			organizationId,
			workItemId: input.workItemId,
			recoveryBinding: binding,
		});
		await recordObservedLearningInteraction(context, {
			organizationId,
			clientEventId: await observedLearningEventId(
				"delegation-retry",
				input.workItemId,
				result.retryCount,
			),
			eventKind: "retried",
			surface: "kernel",
			tediId:
				workItem.accountableOwnerType === "tedi"
					? workItem.accountableOwnerId
					: null,
			issueKey: "kernel-delegation-retry",
			targetType: "work_item",
			targetId: input.workItemId,
			threadId: workItem.sourceSessionKey ?? binding.homeRun.conversationId,
			runId: result.childRunId,
			metadata: {
				retryCount: result.retryCount,
			},
		});
		return result;
	});
