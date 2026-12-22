/** Maximum facts per write without operator authority (capability-mutation-gate ADR). */
export const BULK_FACT_ADMISSION_THRESHOLD = 20;

export class BulkFactAdmissionError extends Error {
	readonly code = "BULK_FACT_ADMISSION_BLOCKED";
	constructor(readonly factCount: number) {
		super(
			`bulk admission of ${factCount} facts exceeds the agent ceiling of ${BULK_FACT_ADMISSION_THRESHOLD} per call; a signed-in human or an operator-issued API key must authorize mass memory writes (capability-mutation-gate allowlist) — agent callers admit facts through the normal single-fact learning loop`,
		);
		this.name = "BulkFactAdmissionError";
	}
}

export interface BulkFactAdmissionOptions {
	/**
	 * Set ONLY after the handler layer positively proved a human or an
	 * operator-issued API key (see `isLifecycleOverrideAuthority` /
	 * `agentUnreachableCapabilityFieldsTouched` in apps/api). Every other
	 * caller identity — tedi, m2m, service, service-binding, unresolved —
	 * stays capped. Fails closed when omitted.
	 */
	operatorAuthority?: boolean;
}

export function assertBulkFactAdmission(
	factCount: number,
	options?: BulkFactAdmissionOptions,
): void {
	if (factCount <= BULK_FACT_ADMISSION_THRESHOLD) return;
	if (options?.operatorAuthority) return;
	throw new BulkFactAdmissionError(factCount);
}
