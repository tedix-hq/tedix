export const reviewTimedOut =
	"No one answered the approval within 30 seconds. Reopen Control Mac and run the task again.";
export const approvalExpired =
	"The approval expired before the action could run. Run the task again.";
export const approvalDeclined = "Cancelled. You declined the approval.";

/** Only these fixed descriptions go to tedix.log. Results can include screen content. */
export function sessionEndReason(result: unknown) {
	if (typeof result !== "string") return "session ended";
	if (result === reviewTimedOut) return "approval timed out";
	if (result === approvalExpired) return "approval expired";
	if (result === approvalDeclined) return "approval declined";
	if (result.startsWith("Sharing stopped")) return "stopped";
	if (/^(Cancelled|Task cancelled|The request was interrupted)/.test(result))
		return "task cancelled";
	if (/^(Target changed|The foreground app changed)/.test(result))
		return "target changed";
	if (result.startsWith("done:")) return "task completed";
	if (result.startsWith("blocked:")) return "task blocked";
	if (result.startsWith("Sign in")) return "sign-in required";
	if (result.startsWith("Action failed")) return "action failed";
	if (/Screen Recording|Accessibility|Privacy & Security/.test(result))
		return "permission or access issue";
	if (result.startsWith("Screen analysis is busy")) return "model busy";
	if (result.startsWith("Step limit reached")) return "step limit reached";
	if (result.startsWith("Sharing ended") || result === "Screen sharing ended.")
		return "sharing ended";
	return "session returned";
}
