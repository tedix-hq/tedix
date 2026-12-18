import type { GraphBenchmarkProjectionSnapshot } from "../../schema/graph-retrieval-benchmarks";

export function projectionIdentity(
	snapshot: GraphBenchmarkProjectionSnapshot | null,
): string | null {
	if (
		!snapshot ||
		!Number.isInteger(snapshot.persistedWatermark) ||
		typeof snapshot.projectionEpoch !== "string" ||
		snapshot.projectionEpoch.trim().length === 0
	) {
		return null;
	}
	return `${snapshot.projectionEpoch}@${snapshot.persistedWatermark}`;
}

/**
 * A benchmark can certify only the projection it actually exercised. Health
 * at evaluation time is insufficient if the D1 watermark/epoch moved after
 * the immutable run snapshot was captured.
 */
export function matchesCertifiedGraphBenchmarkProjectionSnapshot(
	immutable: GraphBenchmarkProjectionSnapshot | null,
	current: GraphBenchmarkProjectionSnapshot | null,
): boolean {
	return (
		immutable?.configured === true &&
		immutable.healthy === true &&
		immutable.passesGate === true &&
		current?.configured === true &&
		current.healthy === true &&
		current.passesGate === true &&
		projectionIdentity(immutable) !== null &&
		projectionIdentity(immutable) === projectionIdentity(current)
	);
}
