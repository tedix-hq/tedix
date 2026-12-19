import type { RationaleProofRefKind } from "@tedix/api-contract/constants/enums";
import type { OutcomeStatus } from "../../schema/rationale-records";

/** Span-checkable proof for an outcome claim (WS1). */
export interface RationaleProofRef {
	kind: RationaleProofRefKind;
	ref: string;
}

/**
 * Proof-gated outcome resolution (WS1): a `success` claim without a
 * span-checkable proof ref resolves to `unverified`, never `success`.
 */
export function resolveOutcomeStatusForProof(
	outcomeStatus: "success" | "failure" | "partial",
	proofRef: RationaleProofRef | undefined,
): OutcomeStatus {
	if (outcomeStatus === "success" && !proofRef) return "unverified";
	return outcomeStatus;
}
