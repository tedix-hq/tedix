/** The existing leading final-answer protocol; this is a task result, not runtime status. */
export type DeclaredDelegationOutcome =
	| "succeeded"
	| "failed"
	| "needs_follow_up";

const DELEGATION_OUTCOME_PREFIX =
	/^\s*Outcome: (succeeded|failed|needs_follow_up)(?:[ \t]+—[ \t]*(?:\r?\n)?|[ \t]*(?:\r?\n|$))(?:[ \t]*\r?\n)*/;

export function declaredDelegationOutcome(
	text: string | null | undefined,
): DeclaredDelegationOutcome | null {
	const outcome = text?.match(DELEGATION_OUTCOME_PREFIX)?.[1];
	return (outcome as DeclaredDelegationOutcome | undefined) ?? null;
}

export function stripDelegationOutcome(text: string): string {
	return text.replace(DELEGATION_OUTCOME_PREFIX, "");
}
