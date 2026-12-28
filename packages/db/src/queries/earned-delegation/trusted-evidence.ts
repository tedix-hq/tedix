import type {
	competencyObservationAttestations,
	competencyObservations,
} from "../../schema/competency-observations";

export type ObservationForEvaluation =
	typeof competencyObservations.$inferSelect;
export type AttestationForEvaluation =
	typeof competencyObservationAttestations.$inferSelect;

export function trustedIndependentAttestation(
	attestation: AttestationForEvaluation,
	observation: ObservationForEvaluation,
): boolean {
	return (
		attestation.independenceVerified &&
		(attestation.principalType === "user" ||
			attestation.principalType === "certification_service") &&
		(attestation.principalType !== observation.evaluatorType ||
			attestation.principalId !== observation.evaluatorId)
	);
}

export function trustedIndependentSupport(
	attestation: AttestationForEvaluation,
	observation: ObservationForEvaluation,
): boolean {
	return (
		attestation.verdict === "supports" &&
		trustedIndependentAttestation(attestation, observation)
	);
}

export function hasCanonicalEvaluationProvenance(
	observation: ObservationForEvaluation,
): boolean {
	return (
		observation.sourceKind === "harness_eval_run" &&
		Boolean(observation.evaluationRunId) &&
		observation.sourceId === observation.evaluationRunId &&
		observation.classificationMethod.startsWith(
			"canonical_harness_eval_run:",
		) &&
		typeof observation.metadata?.experienceClusterId === "string" &&
		observation.metadata.experienceClusterId.length > 0
	);
}

export function mean(values: number[]): number {
	return values.length === 0
		? 0
		: values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function rounded(value: number, digits = 4): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}
