import { controlHomeRunSteering } from "./run-steering";
import { steeringWithdrawalEventId } from "@tedix/db/queries/kernel-runtime-steering";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { AUTHZ, userHoldsPermission } from "../../orpc-authorization";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { deriveApprovalAuthority } from "../kernel/context-app-capabilities";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { ensureHomeConversationAccess } from "../kernel/kernel-event-rows";
import { nonNullRecord, resolveOrganizationId } from "../kernel/runtime-shared";
import {
	observedLearningEventId,
	recordObservedLearningInteraction,
} from "../../../services/learning-interaction-recorder";
import { authed } from "./policy-normalization";
import {
	cancelKernelRunCore,
	steerKernelRunCore,
} from "./kernel-run-cancel-steer";

export const cancelRunRoute = authed.cancelRun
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
			const startedBy = nonNullRecord(
				nonNullRecord(existingRun.metadata)?.redriveInput,
			)?.descopeUserId;
			const userId = context.descopeUserId ?? context.user?.sub;
			if (!userId || startedBy !== userId)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Members may stop only their own Home runs",
				);
		}
		await ensureHomeConversationAccess(context, {
			conversationId: existingRun.conversationId,
			organizationId,
			required: "edit",
		});
		return cancelKernelRunCore(context, {
			organizationId,
			homeRunId: input.runId,
			reason: input.reason,
		});
	});

export const controlRunSteeringRoute = authed.controlRunSteering
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const organizationId = resolveOrganizationId(context, input.organizationId);
		const run = await getKernelRuntimeRun(context.db, {
			id: input.runId,
			organizationId,
		});
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Home run not found");
		await ensureHomeConversationAccess(context, {
			conversationId: run.conversationId,
			organizationId,
			required: "edit",
		});
		const messages = await controlHomeRunSteering(context, run, {
			action: input.action,
		});
		if (input.action === "withdraw") {
			const current = await controlHomeRunSteering(context, run, {
				action: "inspect",
			});
			for (const message of current.filter(
				(message) => message.status === "withdrawn",
			)) {
				await insertKernelRuntimeEvent(context, {
					id: steeringWithdrawalEventId(organizationId, message.id),
					organizationId,
					conversationId: run.conversationId,
					runId: run.id,
					messageId: message.id,
					kind: "message.progress",
					payload: { action: "home.steering.withdrawn" },
				});
			}
		}
		return { messages };
	});

export const steerRunRoute = authed.steerRun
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
		await ensureHomeConversationAccess(context, {
			conversationId: existingRun.conversationId,
			organizationId,
			required: "edit",
		});
		const result = await steerKernelRunCore(context, {
			organizationId,
			homeRunId: input.runId,
			instruction: input.instruction,
			idempotencyKey: input.idempotencyKey,
		});
		const steeredAt = result.run.updatedAt ?? new Date().toISOString();
		await recordObservedLearningInteraction(context, {
			organizationId,
			clientEventId: await observedLearningEventId(
				"kernel-steer",
				input.runId,
				steeredAt,
			),
			eventKind: "edited",
			surface: "kernel",
			issueKey: "kernel-run-steering",
			targetType: "kernel_run",
			targetId: input.runId,
			threadId: existingRun.conversationId,
			runId: input.runId,
			metadata: {
				instructionChars: input.instruction.length,
			},
			occurredAt: steeredAt,
		});
		return result;
	});

/**
 * The operator path of a held Home delegation. Tedis never decide here — the
 * Work approval plane (`workApprovals.decide`) is their only route, with its
 * designated-approver and requester≠approver checks. A human principal must
 * carry approval authority (an active org owner or admin, the same rule that
 * derives `speaker.approvalAuthority` for the dispatch gate). API keys and
 * internal service bindings are authorized by their scope plane.
 */
export async function assertHomeDelegationOperatorAuthority(
	context: BaseContext,
	organizationId: string,
): Promise<void> {
	if (context.authType === "tedi" || context.tediId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Tedis decide held Home delegations through the Work approval plane, not respondApproval",
		);
	}
	const subject =
		context.authType === "user" || context.authType === "service-binding"
			? (context.descopeUserId ?? context.user?.sub ?? null)
			: null;
	if (context.authType === "user" && !subject) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Resolving a Home delegation requires an identified operator",
		);
	}
	if (!subject) return;
	const member = await getMemberByUserId(context.db, organizationId, subject);
	if (
		!member ||
		member.status !== "active" ||
		!deriveApprovalAuthority(member.role)
	) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Resolving a Home delegation requires an active organization owner or admin",
		);
	}
}
