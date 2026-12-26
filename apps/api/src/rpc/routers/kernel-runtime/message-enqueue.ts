import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import {
	claimKernelExecutionPolicy,
	endUnstartedKernelClaim,
	KernelExecutionPolicyConflictError,
} from "../../../kernel/runtime-submission-bridge";
import { authed } from "./policy-normalization";
import { checkMessageInput, prepareMessageInput } from "./message-input-checks";
import { resolveMessageTargetRouting } from "./message-target-routing";
import {
	applyMessageGovernance,
	readMessageGovernance,
} from "./message-governance";
import { prepareMessageDelegation } from "./message-direct-delegation";
import { persistAndDispatchMessageRun } from "./message-run-persistence";

export const enqueueMessageRoute = authed.enqueueMessage
	.use(AUTHZ.homeUse)
	.handler(async ({ context, input }) => {
		const enqueueStartedAtMs = Date.now();

		const scope = await checkMessageInput(context, input);
		const { organizationId, conversationId, runId } = scope;
		const routing = await resolveMessageTargetRouting(context, input, scope);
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
		try {
			const message = await prepareMessageInput(context, input, scope);
			const governance = await applyMessageGovernance(
				context,
				input,
				scope,
				routing,
				message,
				ingressReads,
			);
			const delegation = await prepareMessageDelegation(
				context,
				input,
				scope,
				routing,
				message,
				governance,
			);
			return await persistAndDispatchMessageRun(context, input, {
				scope,
				routing,
				message,
				governance,
				delegation,
				claimedSubmission,
				enqueueStartedAtMs,
			});
		} catch (error) {
			await endUnstartedKernelClaim(context.db, { runId, organizationId });
			throw error;
		}
	});
