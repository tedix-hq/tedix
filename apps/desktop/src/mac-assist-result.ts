export const reviewTimedOut =
	"No one answered the approval within 30 seconds. Run the task again.";
export const approvalExpired =
	"The approval expired before the action could run. Run the task again.";
export const approvalDeclined = "Cancelled. You declined the approval.";
export const frameTimedOut = "Could not get a fresh picture. Try again.";
export const screenRequestTimedOut =
	"Tedix Cloud didn’t open the screen analysis stream in time. Check your connection and try again.";
export const connectionLost = "The connection to Tedix was lost. Try again.";
export const firstStepTimedOut =
	"Screen analysis timed out. Check the screen before retrying.";

export const noOrganizationOpen =
	"No organization is open. Open an organization in Tedix, then reopen Control Mac.";

/** The substitution belongs in the result; the surrounding field stays with the planner. */
export function typingAdjustment(receipt: string) {
	if (receipt.startsWith("Text inserted. macOS changed "))
		return receipt.split("\n", 1)[0]?.slice("Text inserted. ".length);
}

export const localPlanFailure = {
	localTimeout:
		"The local model didn’t finish screen analysis within 60 seconds. Check that the model is loaded and try again.",
	localConnection:
		"The connection to the local model failed. Check that the server is running.",
	localIncomplete:
		"The local model’s response was cut off. Check the server log and try again.",
	localHttpError:
		"The local server returned an error. Check the loaded model and server log.",
	localEmpty:
		"The local model returned no text. Check that the model supports images and structured output.",
	localMalformed:
		"The local model returned an unreadable response. Check that it supports structured output.",
} as const;

export function turnResult(
	result: string,
	stopped: boolean,
	interrupted: boolean,
) {
	if (result === reviewTimedOut) return "reviewExpired";
	if (result === approvalDeclined) return "declined";
	if (stopped) return "stopped";
	if (interrupted) return "interrupted";
	if (result === localPlanFailure.localTimeout) return "localTimeout";
	if (result === localPlanFailure.localConnection) return "localConnection";
	if (result === localPlanFailure.localIncomplete) return "localIncomplete";
	if (result === localPlanFailure.localHttpError) return "localHttpError";
	if (result === localPlanFailure.localEmpty) return "localEmpty";
	if (result === localPlanFailure.localMalformed) return "localMalformed";
	if (result === frameTimedOut) return "frameTimeout";
	if (result === screenRequestTimedOut) return "requestTimeout";
	if (result === firstStepTimedOut) return "firstStepTimeout";
	return result.startsWith("done:") ? "reportedDone" : "other";
}

export const stoppedByPerson = "Stopped · Microphone off";

/** Only these fixed descriptions go to tedix.log. Results can include screen content. */
export function sessionEndReason(result: unknown) {
	if (typeof result !== "string") return "session ended";
	if (result === reviewTimedOut) return "approval timed out";
	if (result === approvalExpired) return "approval expired";
	if (result === approvalDeclined) return "approval declined";
	if (/^(Sharing stopped|Stopped ·)/.test(result)) return "stopped";
	if (/^(Cancelled|Task cancelled|The request was interrupted)/.test(result))
		return "task cancelled";
	// Input may have gone out, even where the window changed too.
	if (
		/^Could not (confirm the action\.|verify the edit\.)|Check whether the action went through/.test(
			result,
		)
	)
		return "action unconfirmed";
	if (
		/^(Target changed|The foreground app changed|The window changed)/.test(
			result,
		)
	)
		return "target changed";
	if (result.startsWith("done:")) return "task completed";
	if (result.startsWith("blocked:")) return "task blocked";
	if (result === noOrganizationOpen) return "no organization open";
	if (result.startsWith("Sign in")) return "sign-in required";
	if (/Screen Recording|Accessibility|Privacy & Security/.test(result))
		return "permission or access issue";
	if (result.startsWith("Screen analysis is busy")) return "model busy";
	if (result.startsWith("Step limit reached")) return "step limit reached";
	if (result.startsWith("Sharing ended") || result === "Screen sharing ended.")
		return "sharing ended";
	return "session returned";
}
