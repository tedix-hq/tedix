import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import {
	DISPATCHER_ATTEMPT_CAPTURE_LOOKBACK_MS,
	listUncapturedDispatcherAttempts,
} from "@tedix/db/queries/kernel-requests/dispatcher";
import { receiveKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import type { BaseContext } from "../rpc/orpc";
import { receivedKernelRequest } from "./request-coordinator";

/** Records each newly settled dispatcher Attempt once; reconciliation does the rest. */
export async function captureDispatcherWorkAttempts(
	context: BaseContext,
	organizationId: string,
	policy: KernelRequestPolicy,
) {
	if (!policy.workAttemptDelivery) return 0;
	const now = new Date().toISOString();
	const attempts = await listUncapturedDispatcherAttempts(context.db, {
		organizationId,
		since: new Date(
			Date.now() - DISPATCHER_ATTEMPT_CAPTURE_LOOKBACK_MS,
		).toISOString(),
		limit: 20,
		workItemIds: policy.workAttemptDelivery.workItemIds,
	});
	for (const attempt of attempts)
		await receiveKernelRequest(context.db, {
			id: `attempt:${attempt.id}`,
			organizationId,
			ownerUserId: attempt.executorId,
			sourceKind: "work_attempt",
			sourceId: attempt.id,
			snapshot: { ...receivedKernelRequest(), workItemId: attempt.workItemId },
			nextOwner: policy.nextOwner,
			nextAction: "file_request",
			nextDueAt: now,
			lastEventId: `attempt:${attempt.id}:1`,
			createdAt: now,
			updatedAt: now,
		});
	return attempts.length;
}
