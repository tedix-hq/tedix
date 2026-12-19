/**
 * The heading a delegated child must write above the quoted output of its
 * verify command. The dispatch text asks for it verbatim; the classifier
 * looks for it (as a line start, tolerating markdown emphasis) before it
 * lets a success report stand.
 */
export const VERIFICATION_OUTPUT_HEADING = "Verification output:";
/** Stop reason id for a success report that skipped the required verification. */
export const VERIFICATION_MISSING_STOP_REASON = "verification_missing";
// The heading may carry Markdown noise and an ordered-list marker: a child
// asked to report in numbered steps writes "4. Verification output:".
const VERIFICATION_OUTPUT_RE =
	/(?:^|\n)[\s#*>`_-]*(?:\d{1,3}[.)]\s*)?[\s#*>`_-]*Verification output:/i;
const MAX_VERIFY_COMMAND_LEN = 500;

/** Whether the child's text carries a `Verification output:` section. */
export function hasVerificationOutput(
	text: string | null | undefined,
): boolean {
	return typeof text === "string" && VERIFICATION_OUTPUT_RE.test(text);
}

/**
 * Read the verify command off a Home run's opaque `metadata` JSON column —
 * `metadata.delegationWorkOrder.verifyCommand`, written only by
 * `buildDelegationWorkOrder`. Any other shape resolves to `null`.
 */
export function delegationVerifyCommand(metadata: unknown): string | null {
	if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
		return null;
	}
	const workOrder = (metadata as Record<string, unknown>).delegationWorkOrder;
	if (!workOrder || typeof workOrder !== "object" || Array.isArray(workOrder)) {
		return null;
	}
	const value = (workOrder as Record<string, unknown>).verifyCommand;
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed ? trimmed.slice(0, MAX_VERIFY_COMMAND_LEN) : null;
}

/**
 * The child-facing verification requirement, rendered identically by every
 * dispatch text (rendered work order, direct delegation, raw fallback) so the
 * classifier's expectation and the instruction never drift apart.
 */
export function verificationRequirementLines(verifyCommand: string): string[] {
	return [
		"Verification:",
		`- Before reporting, run this exact command in your own environment: ${verifyCommand}`,
		`- Quote its final output (bounded to the last ~40 lines) under a \`${VERIFICATION_OUTPUT_HEADING}\` heading in your reply.`,
		"- If the command does not pass, report `Outcome: failed` or begin with `Partial result:` — never `Outcome: succeeded`.",
		`- A success report without a \`${VERIFICATION_OUTPUT_HEADING}\` section is treated as partial by Home.`,
	];
}

/** Failure-policy clause appended when a delegation carries a verify command. */
export function verificationFailurePolicyClause(): string {
	return `a success report without a "${VERIFICATION_OUTPUT_HEADING}" section quoting the verify command's output is treated as partial`;
}
