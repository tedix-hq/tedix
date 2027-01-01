/** What an organization's gating policy says about autonomous dispatch; absent = no opinion. */
export function dispatchPolicyEffect(
	record: Record<string, unknown>,
): "allow" | "deny" | undefined {
	if (record.dispatch === "allow" || record.dispatch === "deny")
		return record.dispatch;
	if (record.autoDispatch === true) return "allow";
	if (record.autoDispatch === false) return "deny";
	if (record.requiresApproval === true) return "deny";
	if (record.requiresApproval === false) return "allow";
	return undefined;
}
