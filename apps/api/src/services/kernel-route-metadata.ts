import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";

export function parseEvalMetadata(
	value: unknown,
	label: string,
): Record<string, JsonValue> {
	const parsed = JsonValueSchema.safeParse(value);
	if (
		!parsed.success ||
		parsed.data === null ||
		typeof parsed.data !== "object" ||
		Array.isArray(parsed.data)
	) {
		throw new Error(`${label} must be a JSON object`);
	}
	return parsed.data;
}

export function recordOrNull(val: unknown): Record<string, unknown> | null {
	if (val && typeof val === "object" && !Array.isArray(val)) {
		return val as Record<string, unknown>;
	}
	return null;
}

/**
 * Recover the work-order contract's success criteria from run metadata. The
 * contract rides as an extra JSON key on `homeDelegation.workOrder` (no
 * api-contract schema field), so read it defensively: anything malformed →
 * empty list → the contract signal is simply not reported.
 */
export function recoverContractSuccessCriteria(
	metadata: Record<string, unknown>,
): string[] {
	const homeDelegation = recordOrNull(metadata.homeDelegation);
	const workOrder = recordOrNull(homeDelegation?.workOrder);
	const contract = recordOrNull(workOrder?.contract);
	const criteria = contract?.successCriteria;
	if (!Array.isArray(criteria)) return [];
	return criteria.filter(
		(item): item is string =>
			typeof item === "string" && item.trim().length > 0,
	);
}

/**
 * Resolve the delegated target tedi id for a delegate_tedi run from the run
 * metadata, in precedence order: the top-level `delegatedTediId` stamp (set on
 * auto-dispatch turns), then the constructed work order's `targetTediId`
 * (nested under `homeDelegation`), then the route's own `targetTediId`. Returns
 * null when none resolve (e.g. a plan-only delegation with no single target) —
 * such runs are skipped by the tedi-selection write.
 */
export function resolveDelegatedTediId(
	metadata: Record<string, unknown> | null | undefined,
): string | null {
	if (!metadata) return null;
	const top = metadata.delegatedTediId;
	if (typeof top === "string" && top.trim()) return top.trim();

	const homeDelegation = recordOrNull(metadata.homeDelegation);
	const workOrder = recordOrNull(homeDelegation?.workOrder);
	const woTarget = workOrder?.targetTediId;
	if (typeof woTarget === "string" && woTarget.trim()) return woTarget.trim();

	const route = recordOrNull(metadata.kernelRoute);
	const routeTarget = route?.targetTediId;
	if (typeof routeTarget === "string" && routeTarget.trim()) {
		return routeTarget.trim();
	}
	return null;
}

export function routerVersionFromMetadata(
	metadata: Record<string, unknown> | null | undefined,
): string | null {
	if (!metadata) return null;
	const top = metadata.routerVersion;
	if (typeof top === "string" && top) return top;
	const route = recordOrNull(metadata.kernelRoute);
	const nested = route?.routerVersion;
	return typeof nested === "string" && nested ? nested : null;
}
