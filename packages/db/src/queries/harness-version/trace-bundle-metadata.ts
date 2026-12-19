import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import {
	type TraceBundleWorkstation,
	TraceBundleWorkstationSchema,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import {
	type JsonObject,
	optionalJsonObject,
	safeJsonObject,
} from "./persistence-json";

/**
 * Union two id lists, order-preserving + de-duped + null-safe. The trace bundle
 * is emitted from TWO independent queued steps (ledger-mirror has the event ids;
 * the brain-bridge re-emit has the rationale/artifact ids), so whichever lands
 * second must MERGE its ids into the existing row rather than no-op.
 */
export function unionTraceBundleIds(
	existing: readonly string[] | null | undefined,
	incoming: readonly string[] | null | undefined,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of [...(existing ?? []), ...(incoming ?? [])]) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}

function unionMetadataStringArray(
	existing: unknown,
	incoming: unknown,
): string[] | undefined {
	if (!Array.isArray(existing) && !Array.isArray(incoming)) return undefined;
	const merged = unionTraceBundleIds(
		Array.isArray(existing)
			? existing.filter((id) => typeof id === "string")
			: [],
		Array.isArray(incoming)
			? incoming.filter((id) => typeof id === "string")
			: [],
	);
	return merged;
}

function mergeTraceBundleWorkstation(
	existing: JsonValue | undefined,
	incoming: JsonValue | undefined,
): TraceBundleWorkstation | undefined {
	const existingWorkstation = TraceBundleWorkstationSchema.safeParse(existing);
	const incomingWorkstation = TraceBundleWorkstationSchema.safeParse(incoming);
	const existingData = existingWorkstation.success
		? existingWorkstation.data
		: null;
	const incomingData = incomingWorkstation.success
		? incomingWorkstation.data
		: null;
	if (!existingData && !incomingData) return undefined;
	const preferred = incomingData ?? existingData;
	if (!preferred) return undefined;
	return {
		profileId: preferred.profileId,
		workstationId: preferred.workstationId,
		leaseId: incomingData?.leaseId ?? existingData?.leaseId ?? null,
		sessionIds: unionTraceBundleIds(
			existingData?.sessionIds,
			incomingData?.sessionIds,
		),
		participantIds: unionTraceBundleIds(
			existingData?.participantIds,
			incomingData?.participantIds,
		),
	};
}

export function traceBundleMetadata(
	metadata: Record<string, unknown> | null | undefined,
	workstation: TraceBundleWorkstation | null | undefined,
): JsonObject | null {
	const next = mergeTraceBundleMetadata(
		metadata,
		workstation ? { workstation } : null,
	);
	return next && Object.keys(next).length > 0 ? next : null;
}

/**
 * Merge trace metadata from the two independent isolate emitters. Incoming keys
 * can fill/refresh the envelope, but id arrays inside `bodyExecutionResult`
 * merge like top-level trace ids so a later ids-only emission cannot erase
 * artifact/rationale evidence from the bridge path.
 */
export function mergeTraceBundleMetadata(
	existing: Record<string, unknown> | null | undefined,
	incoming: Record<string, unknown> | null | undefined,
): JsonObject | null {
	const existingObject = optionalJsonObject(
		existing,
		"existing trace bundle metadata",
	);
	const incomingObject = optionalJsonObject(
		incoming,
		"incoming trace bundle metadata",
	);
	if (!existingObject && !incomingObject) return null;

	const merged: JsonObject = {
		...existingObject,
		...incomingObject,
	};
	const existingResult = safeJsonObject(existingObject?.bodyExecutionResult);
	const incomingResult = safeJsonObject(incomingObject?.bodyExecutionResult);

	if (existingResult || incomingResult) {
		const bodyExecutionResult: JsonObject = {
			...existingResult,
			...incomingResult,
		};
		for (const key of ["approvalIds", "artifactIds", "runtimeServices"]) {
			const unioned = unionMetadataStringArray(
				existingResult?.[key],
				incomingResult?.[key],
			);
			if (unioned) bodyExecutionResult[key] = unioned;
		}
		merged.bodyExecutionResult = bodyExecutionResult;
	}

	const workstation = mergeTraceBundleWorkstation(
		existingObject?.workstation,
		incomingObject?.workstation,
	);
	if (workstation) {
		merged.workstation = JsonValueSchema.parse(workstation);
	}

	return Object.keys(merged).length > 0 ? merged : null;
}
