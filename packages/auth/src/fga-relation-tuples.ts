/**
 * Descope AuthZ 1.0 models `app` with `operator` and `observer` relations,
 * both targeting `user`.
 */
export function appRelation(
	appId: string,
	relation: "operator" | "observer",
	descopeUserId: string,
) {
	return {
		resource: appId,
		resourceType: "app",
		relation,
		target: descopeUserId,
		targetType: "user",
	};
}

type AppRelation = ReturnType<typeof appRelation>;
type CheckedRelation = {
	allowed: boolean;
	tuple: Omit<AppRelation, "resourceType" | "targetType" | "relation"> & {
		relation: string;
		resourceType?: string;
		targetType?: string;
	};
};

// Descope answers an untyped target with targetType "none" and may leave a
// type empty. Both mean unset.
function typeMatches(answered: string | undefined, expected: string) {
	return !answered || answered === "none" || answered === expected;
}

export function matchesRelation(
	tuple: CheckedRelation["tuple"],
	expected: AppRelation,
) {
	return (
		tuple.resource === expected.resource &&
		tuple.target === expected.target &&
		tuple.relation === expected.relation &&
		typeMatches(tuple.resourceType, "app") &&
		typeMatches(tuple.targetType, "user")
	);
}

/** Names which fields of a rejected allowed answer differed; no identifiers. */
function logRejectedAllowedAnswer(
	results: CheckedRelation[],
	expected: AppRelation,
	matchingCount: number,
): void {
	const candidate = results.find(
		(entry) =>
			entry.allowed === true &&
			entry.tuple.resource === expected.resource &&
			entry.tuple.relation === expected.relation,
	);
	if (!candidate) return;
	console.warn("[FGA] Allowed app answer rejected", {
		matchingCount,
		targetMatches: candidate.tuple.target === expected.target,
		resourceType: candidate.tuple.resourceType ?? null,
		targetType: candidate.tuple.targetType ?? null,
	});
}

// Provider answers cannot expand the requested objects or principals. Repeated
// identical answers agree; an allow/deny pair for the same tuple is ambiguous.
export function allowedRequestedRelations(
	results: CheckedRelation[],
	requested: AppRelation[],
): AppRelation[] {
	return requested.filter((expected) => {
		const matching = results.filter((entry) =>
			matchesRelation(entry.tuple, expected),
		);
		const allowed =
			matching.length > 0 && matching.every((entry) => entry.allowed === true);
		if (!allowed && matching.length !== 1) {
			logRejectedAllowedAnswer(results, expected, matching.length);
		}
		return allowed;
	});
}
