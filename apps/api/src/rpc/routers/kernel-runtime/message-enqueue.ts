import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	claimKernelExecutionPolicy,
	endUnstartedKernelClaim,
	KernelExecutionPolicyConflictError,
} from "../../../kernel/runtime-submission-bridge";
import { stepMarks } from "../../../lib/step-marks";
import { authed } from "./procedures";
import {
	checkMessageInput,
	type ParsedHomeMessageInput,
	prepareMessageInput,
} from "./message-input-checks";
import { chatWorkspaceId } from "../kernel/conversation-ids";
import type { BaseContext } from "../../context";
import { resolveMessageTargetRouting } from "./message-target-routing";
import {
	applyMessageGovernance,
	readMessageGovernance,
} from "./message-governance";
import { prepareMessageDelegation } from "./message-direct-delegation";
import { persistAndDispatchMessageRun } from "./message-run-persistence";

async function startMessageRun(
	context: BaseContext,
	input: ParsedHomeMessageInput,
) {
	const enqueueStartedAtMs = Date.now();
	// Time and database calls per step, so a slow send shows which step
	// held it.
	const { steps, mark: markStep } = stepMarks();

	const scope = await checkMessageInput(context, input);
	markStep("inputChecked");
	const { organizationId, conversationId, runId } = scope;
	const routing = await resolveMessageTargetRouting(context, input, scope);
	markStep("routed");
	const ingressReads = readMessageGovernance(context, scope, routing);
	let claimedSubmission;
	try {
		claimedSubmission = await claimKernelExecutionPolicy(context.db, {
			runId,
			organizationId,
			conversationId,
			idempotencyKey: input.idempotencyKey,
			delegatedTediId: input.delegateToTediId,
			executionPolicy: input.executionPolicy,
		});
	} catch (error) {
		if (!(error instanceof KernelExecutionPolicyConflictError)) throw error;
		throw createError(
			ErrorCodes.CONFLICT,
			"This idempotency key is already bound to a different Home execution policy or identity",
		);
	}
	markStep("claimed");
	try {
		const message = await prepareMessageInput(context, input, scope);
		markStep("inputPrepared");
		const governance = await applyMessageGovernance(
			context,
			input,
			scope,
			routing,
			message,
			ingressReads,
		);
		markStep("governed");
		const delegation = await prepareMessageDelegation(
			context,
			input,
			scope,
			routing,
			message,
			governance,
		);
		markStep("delegationPrepared");
		return await persistAndDispatchMessageRun(context, input, {
			scope,
			routing,
			message,
			governance,
			delegation,
			claimedSubmission,
			enqueueStartedAtMs,
			markStep,
		});
	} catch (error) {
		await endUnstartedKernelClaim(context.db, { runId, organizationId });
		throw error;
	} finally {
		markStep("total");
		console.info({ event: "kernel.enqueue_message.steps", ...steps });
	}
}

export const enqueueMessageRoute = authed.enqueueMessage
	.use(AUTHZ.homeUse)
	.handler(({ context, input }) => {
		if (input.conversationId && chatWorkspaceId(input.conversationId))
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This chat belongs to a workspace. Send the message in that workspace.",
			);
		return startMessageRun(context, input);
	});

/**
 * The same start for a run whose chat is in a workspace: same checks, approval
 * and records, without a Home chat. Only `startTediRunInChat` calls it.
 */
export const startWorkspaceChatRun = authed.enqueueMessage
	.use(AUTHZ.homeUse)
	.handler(({ context, input }) => startMessageRun(context, input));
