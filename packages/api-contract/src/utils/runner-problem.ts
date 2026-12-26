function reportedDetail(reason: string): string {
	const readiness = /(?:Error: )?Admission not ready:/i.exec(reason);
	const jsonStart = reason.indexOf("[{", readiness?.index ?? 0);
	if (jsonStart !== -1) {
		try {
			const parsed = JSON.parse(reason.slice(jsonStart)) as Array<{
				detail?: string;
			}>;
			const details = parsed
				.map((entry) => entry.detail?.trim())
				.filter(Boolean);
			if (details.length > 0) return details.join(" · ");
		} catch {
			// A report may have truncated the JSON after the first detail.
			const detail = /"detail"\s*:\s*"([^"]+)/.exec(reason.slice(jsonStart));
			if (detail?.[1]) return detail[1];
		}
	}
	if (readiness) return "The runner could not start this work.";
	return reason;
}

/** Formats diagnostics saved by current and older runners for people reading them. */
export function runnerProblemDetail(reason: string): string {
	const detail = reportedDetail(reason)
		.replace(/^Dispatcher admission held\b/i, "Dispatcher paused new runs")
		.replace(
			/^Machine admission (?:check failed; new runs are held|could not read its state)\b/i,
			"Could not check whether this machine can start new runs",
		)
		.replace(/\bAdmission held:/gi, "Run paused:")
		.replace(
			/\badmission remains held\b/gi,
			"the runner will not start it again",
		)
		.replace(
			/\bAdmission retry is deferred\b/gi,
			"The runner will try again later",
		)
		.replace(
			/\bfresh admission required\b/gi,
			"the runner must start a new run",
		)
		.replace(/\bunknown error\b/gi, "no error details were reported");
	return /unknown|admission/i.test(detail)
		? "The runner did not report details that can be shown here."
		: detail;
}

/**
 * Whether one line has `first` and, after it, `then`. Reads each line once;
 * `first.*then` starts over at every `first`.
 */
function lineHas(text: string, first: RegExp, then: RegExp): boolean {
	return text.split(/[\n\r\u2028\u2029]/).some((line) => {
		const at = line.search(first);
		return at !== -1 && then.test(line.slice(at));
	});
}

/** Only transport and runner sign-in failures imply a fault across tasks. */
export function sharedRunnerProblem(
	reason: string,
): "server" | "sign_in" | null {
	// Admission holds may quote an earlier server error; the current state is a wait.
	if (
		/not_before|Admission not ready|no ready coordinator/i.test(reason) ||
		lineHas(reason, /approval/i, /used|consumed/i)
	)
		return null;
	if (
		/Server fault:|Worker exceeded memory limit|Reference not found: #\/\$defs\/|\b(?:HTTP|status|exchange failed)\s*(?:[:(]\s*)?5\d\d\b|\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i.test(
			reason,
		) ||
		lineHas(reason, /\bexchange failed/i, /5\d\d\b/)
	)
		return "server";
	if (
		/sign.?in required|login required|login blocked|not authenticated|session expired|invalid refresh token/i.test(
			reason,
		) ||
		lineHas(reason, /session exchange/i, /401|403/)
	)
		return "sign_in";
	return null;
}
