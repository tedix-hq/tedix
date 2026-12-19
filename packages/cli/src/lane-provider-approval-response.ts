export type ProviderApprovalDecision = "approve" | "decline";

export function parseDecisionResponseToApproval(response: {
	body?: string;
	metadata?: Record<string, unknown>;
}): ProviderApprovalDecision | null {
	const optionId =
		typeof response.metadata?.optionId === "string"
			? response.metadata.optionId.trim().toLowerCase()
			: typeof response.metadata?.cardAction === "string"
				? response.metadata.cardAction.trim().toLowerCase()
				: "";
	if (optionId === "approve") return "approve";
	if (optionId === "decline" || optionId === "reject") return "decline";
	const body = (response.body ?? "").trim().toLowerCase();
	if (body === "approve" || body === "approved" || body === "accept")
		return "approve";
	if (body === "decline" || body === "declined" || body === "reject")
		return "decline";
	return null;
}
