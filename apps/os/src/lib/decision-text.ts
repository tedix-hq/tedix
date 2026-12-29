/** Decisions recorded before 29 December 2026 carry the recorder's own terms. */
export function plainDecisionText(text: string): string {
	return text
		.replaceAll("User request:", "Asked:")
		.replaceAll(
			/Canonical tool receipts: (\d+) total, (\d+) succeeded, (\d+) failed or unavailable\./g,
			"Tools used: $1. $2 worked, $3 did not.",
		)
		.replaceAll(
			"Mechanical runtime fallback: task success was not independently established.",
			"Nobody checked whether the task itself succeeded.",
		);
}
