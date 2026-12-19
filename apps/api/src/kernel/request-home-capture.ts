import type { KernelAcceptanceCheck } from "@tedix/api-contract/schemas/kernel-request";
import { receiveKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import type { BaseContext } from "../rpc/orpc";
import { receivedKernelRequest } from "./request-coordinator";
import { readKernelRequestPolicy } from "./request-policy";

/** Called after ingress auth and before planner/model work; private text stays in the source. */
export async function captureHomeKernelRequest(
	context: BaseContext,
	p: {
		organizationId: string;
		runId: string;
		conversationId: string;
		checks?: KernelAcceptanceCheck[];
	},
) {
	const ownerUserId = context.descopeUserId ?? context.user?.sub;
	if (!ownerUserId) {
		if (p.checks?.length)
			throw new Error("Acceptance requires an authenticated source owner");
		return;
	}
	const policy = await readKernelRequestPolicy(context, p.organizationId);
	if (!policy || policy.homeCaptureEnabled === false) {
		if (p.checks?.length)
			throw new Error("Kernel request acceptance is not configured");
		return;
	}
	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	if (
		policy.homeConversationIds &&
		!policy.homeConversationIds.includes(p.conversationId)
	) {
		if (p.checks?.length)
			throw new Error(
				"Conversation is outside the configured acceptance cohort",
			);
		return;
	}
	const row = await receiveKernelRequest(context.db, {
		id: `home:${p.runId}`,
		organizationId: p.organizationId,
		ownerUserId,
		sourceKind: "home",
		sourceId: p.runId,
		conversationId: p.conversationId,
		snapshot: { ...receivedKernelRequest(), checks: p.checks ?? [] },
		nextOwner: policy.nextOwner,
		nextAction: "file_request",
		nextDueAt: new Date(nowMs + policy.retryMs).toISOString(),
		lastEventId: `home:${p.runId}:1`,
		createdAt: now,
		updatedAt: now,
	});
	return row?.id;
}
