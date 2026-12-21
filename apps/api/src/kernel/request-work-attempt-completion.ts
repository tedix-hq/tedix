import {
	KernelRequestPolicySchema,
	type KernelAcceptanceObservation,
} from "@tedix/api-contract/schemas/kernel-request";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import { getActiveOrganizationPolicyPack } from "@tedix/db/queries/kernel-runtime-support";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { completeWorkItem } from "@tedix/db/queries/work-items/work-item-complete";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { KernelRequestRow } from "@tedix/db/schema/kernel-requests";
import type { BaseContext } from "../rpc/orpc";
import { runKernelAcceptanceChecks } from "./request-coordinator";
import {
	deliveryChecks,
	workCommitDeliveryReader,
} from "./request-work-attempt-commit-reader";

export class StewardAuthorityPending extends Error {}
export class DeliveryVerificationFailed extends Error {
	constructor(
		readonly observations: KernelAcceptanceObservation[],
		readonly requestVersion: number,
		readonly acceptanceKey: string,
	) {
		super("Delivery verification failed");
	}
}

/**
 * Internal timer authority comes from the organization's active policy pack,
 * never a caller's identity or supplied snapshot. Existing verified requests
 * drain after opt-in; the normal completion mutation fences concurrent changes.
 */
export async function completeVerifiedDispatcherWork(
	context: BaseContext,
	p: {
		organizationId: string;
		workItemId: string;
		requestId: string;
		ownerUserId: string;
	},
): Promise<{
	status:
		| "completed"
		| "already_closed"
		| "steward_authority_required"
		| "verification_pending"
		| "superseded";
}> {
	const work = await getWorkItemById(
		context.db,
		p.workItemId,
		p.organizationId,
	);
	if (
		!work ||
		work.disposition === "completed" ||
		work.disposition === "cancelled"
	)
		return { status: "already_closed" };
	const pack = await getActiveOrganizationPolicyPack(
		context.db,
		p.organizationId,
	);
	const parsed = KernelRequestPolicySchema.safeParse(
		pack?.definition.kernelRequestCoordinator,
	);
	const policy = parsed.success ? parsed.data : null;
	const authority = policy?.workAttemptDelivery?.completion;
	if (
		!policy?.enabled ||
		!authority ||
		!work.projectId ||
		!authority.projectIds.includes(work.projectId) ||
		(policy.workAttemptDelivery?.workItemIds &&
			!policy.workAttemptDelivery.workItemIds.includes(work.id)) ||
		work.workKind !== "coding" ||
		!["low", "medium"].includes(work.riskLevel) ||
		work.disposition !== "accepted"
	)
		return { status: "steward_authority_required" };
	const row = await getKernelRequest(context.db, {
		organizationId: p.organizationId,
		ownerUserId: p.ownerUserId,
		id: p.requestId,
	});
	const s = row?.snapshot;
	if (
		!row ||
		row.sourceKind !== "work_attempt" ||
		s?.workItemId !== work.id ||
		s.state !== "verifying" ||
		s.outcome !== "verified" ||
		s.delivery?.status !== "pending" ||
		s.attemptId !== row.sourceId ||
		!s.checks.length ||
		s.checks.some((c) => c.kind !== "work_commit_delivery" || !c.commitSha)
	)
		return { status: "verification_pending" };
	const latest = (
		await listWorkItemAttempts(context.db, {
			orgId: p.organizationId,
			workItemId: work.id,
			limit: 1,
		})
	).data[0];
	if (!latest || latest.id !== row.sourceId) return { status: "superseded" };
	if (
		latest.runtimeState !== "finished" ||
		latest.outcome !== "succeeded" ||
		!latest.finishedAt ||
		!latest.metadata.dispatchVersion
	)
		return { status: "verification_pending" };
	if (
		stableStringify(deliveryChecks(latest, work.workKind)) !==
		stableStringify(s.checks)
	)
		return { status: "verification_pending" };
	// Recheck on activation/retry: a persisted success must not outlive a rollback.
	const observations = await runKernelAcceptanceChecks(
		s.checks,
		workCommitDeliveryReader(
			context,
			row,
			latest,
			policy.workAttemptDelivery!,
			policy,
		),
		() => new Date().toISOString(),
	);
	if (observations.some((o) => o.status === "fail"))
		throw new DeliveryVerificationFailed(
			observations,
			row.version,
			s.acceptanceKey!,
		);
	if (observations.some((o) => o.status !== "pass"))
		return { status: "verification_pending" };
	const deployed = observations[0]!.observedVersion!;
	try {
		await completeWorkItem(context.db, {
			orgId: p.organizationId,
			workItemId: work.id,
			actor: { type: "system", id: "request-tracker" },
			expectedWorkItemVersion: work.version,
			verifiedDispatcherDelivery: {
				requestId: row.id,
				ownerUserId: row.ownerUserId,
				requestVersion: row.version,
				attemptId: latest.id,
				policyPackId: pack!.id,
				policyDefinition: JSON.stringify(pack!.definition),
			},
			closingComment: {
				id: `${row.id}:completed`,
				body: `Completed by request tracker: Attempt ${latest.id} verified on main and managed Ship ${deployed}.`,
				metadata: {
					requestId: row.id,
					attemptId: latest.id,
					policyPackId: pack!.id,
					evidenceRefs: observations.flatMap((o) => o.evidenceRefs),
				},
			},
		});
	} catch (error) {
		if (error instanceof WorkFactoryError && error.code === "NOT_READY")
			return { status: "verification_pending" };
		throw error;
	}
	return { status: "completed" };
}

/** Writes the verified receipt once, then asks the completion seam. */
export async function recordVerifiedDelivery(
	context: BaseContext,
	current: KernelRequestRow,
	attemptId: string,
	workItemId: string,
) {
	const shas = current.snapshot.checks.flatMap((c) =>
		c.kind === "work_commit_delivery" && c.commitSha ? [c.commitSha] : [],
	);
	const evidenceRefs = current.snapshot.observations.flatMap(
		(o) => o.evidenceRefs,
	);
	const deployed = current.snapshot.observations[0]?.observedVersion;
	await addWorkItemCommentIfAbsent(context.db, {
		id: `${current.id}:verified`,
		orgId: current.organizationId,
		workItemId,
		authorType: "system",
		authorId: "request-tracker",
		body: `Delivery verified for Attempt ${attemptId}: ${shas.join(", ")} reached main after the Attempt started and is in deployed revision ${deployed ?? "unknown"}. Next action: ready to complete. Evidence: ${evidenceRefs.join(", ")}`,
		metadata: {
			deliveryVerification: {
				status: "ready_to_complete",
				requestId: current.id,
				attemptId,
				commitShas: shas,
				deployedSha: deployed ?? null,
				evidenceRefs,
			},
		},
		createdAt: new Date().toISOString(),
	});
	const completion = await completeVerifiedDispatcherWork(context, {
		organizationId: current.organizationId,
		workItemId,
		requestId: current.id,
		ownerUserId: current.ownerUserId,
	});
	if (
		completion.status === "steward_authority_required" ||
		completion.status === "verification_pending"
	)
		throw new StewardAuthorityPending();
	return {
		status: "acknowledged" as const,
		receiptRef: `work-delivery:${current.id}:${completion.status}`,
	};
}
