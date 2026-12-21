const RESULT_IDENTITY_KEY_RE =
	/(?:^id$|Id$|^status$|^revision$|Slug$|^executionEpoch$)/;
const RESULT_IDENTITY_MAX_DEPTH = 4;
const RESULT_IDENTITY_MAX_OBJECTS = 64;
const RESULT_IDENTITY_MAX_STRING_CHARS = 256;

/**
 * Preserve a bounded identity projection for a structured result whose full
 * value may be clipped before it reaches a durable event ledger.
 *
 * Arrays and non-identity leaves are omitted deliberately: callers retain the
 * identifiers needed to join status, run, revision, and skill records without
 * duplicating the full result or leaking arbitrary payload content.
 */
export function structuredResultIdentity(
	value: unknown,
): Record<string, unknown> | null {
	let structured = value;
	if (typeof value === "string") {
		try {
			structured = JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	}
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured)
	) {
		return null;
	}

	let visitedObjects = 0;
	const project = (
		candidate: Record<string, unknown>,
		depth: number,
	): Record<string, unknown> | null => {
		if (depth > RESULT_IDENTITY_MAX_DEPTH) return null;
		visitedObjects += 1;
		if (visitedObjects > RESULT_IDENTITY_MAX_OBJECTS) return null;

		const result: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(candidate)) {
			if (
				RESULT_IDENTITY_KEY_RE.test(key) &&
				(typeof child === "string" ||
					typeof child === "number" ||
					typeof child === "boolean")
			) {
				result[key] =
					typeof child === "string"
						? child.slice(0, RESULT_IDENTITY_MAX_STRING_CHARS)
						: child;
				continue;
			}
			if (child && typeof child === "object" && !Array.isArray(child)) {
				const nested = project(child as Record<string, unknown>, depth + 1);
				if (nested && Object.keys(nested).length > 0) result[key] = nested;
			}
		}
		return Object.keys(result).length > 0 ? result : null;
	};

	return project(structured as Record<string, unknown>, 0);
}
