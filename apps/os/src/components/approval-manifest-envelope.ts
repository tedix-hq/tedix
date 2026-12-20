import type { ApprovalReviewManifest } from "@tedix/api-contract/contracts/tedi-approvals";

export type ManifestDecision = "approve" | "approve_for_grant" | "veto";

export function buildManifestResolution(
	approvalRequestIds: string[],
	manifest: ApprovalReviewManifest,
	choices: Record<string, ManifestDecision>,
) {
	return {
		approvalRequestIds,
		expectedManifestHash: manifest.manifestHash,
		decisions: manifest.actions.flatMap((action) => {
			const decision = choices[action.approval.id];
			return decision
				? [
						{
							approvalRequestId: action.approval.id,
							expectedCanonicalInputHash: action.canonicalInputHash,
							decision,
						},
					]
				: [];
		}),
	};
}

export function formatManifestActionEnvelope(
	action: ApprovalReviewManifest["actions"][number],
	displayPayload: unknown,
) {
	const request = action.approval;
	return JSON.stringify(
		{
			approvalRequestId: request.id,
			tediId: request.tediId,
			organizationId: request.orgId,
			workflowId: request.workflowId,
			actionType: request.actionType,
			description: request.description,
			canonicalInputHash: action.canonicalInputHash,
			expiresAt: request.expiresAt,
			payload: displayPayload,
			evidenceRefs: request.review.evidenceRefs,
			timeout: request.review.timeout,
			interaction: request.review.interaction,
			execution: action.execution,
		},
		null,
		2,
	);
}
