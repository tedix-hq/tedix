/** Only transport and runner sign-in failures imply a fault across tasks. */
export function sharedRunnerProblem(
	reason: string,
): "server" | "sign_in" | null {
	// Admission holds may quote an earlier server error; the current state is a wait.
	if (
		/not_before|Admission not ready|approval.*(?:used|consumed)|no ready coordinator/i.test(
			reason,
		)
	)
		return null;
	if (
		/Server fault:|Worker exceeded memory limit|Reference not found: #\/\$defs\/|\b(?:HTTP|status|exchange failed[^\n]*?)\s*[:(]?\s*5\d\d\b|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i.test(
			reason,
		)
	)
		return "server";
	if (
		/session exchange.*(?:401|403)|sign.?in required|login required|login blocked|not authenticated|session expired|invalid refresh token/i.test(
			reason,
		)
	)
		return "sign_in";
	return null;
}
