/**
 * Which adapters should be queried for a tool
 * - "all": Query all available adapters for the app
 * - "primary": Query only the app's primary adapter
 * - string[]: Query specific adapter IDs
 */
export type AdapterScope = "all" | "primary" | string[];

export type ParsedAdapterScope = {
	mode: "all" | "primary" | "ids";
	adapterIds: string[];
	raw: string | null;
};

export type AdapterScopeParseResult =
	| { success: true; value: ParsedAdapterScope }
	| { success: false; error: string };

/**
 * Strict parser for adapter scope strings stored in D1.
 * Accepts "primary", "all", null/undefined, or a JSON array of non-empty string adapter IDs.
 */
export function parseAdapterScopeStrict(
	value: string | null | undefined,
): AdapterScopeParseResult {
	if (value === undefined || value === null) {
		return {
			success: true,
			value: { mode: "primary", adapterIds: [], raw: null },
		};
	}
	if (value === "primary" || value === "all") {
		return {
			success: true,
			value: { mode: value, adapterIds: [], raw: value },
		};
	}

	try {
		const parsed = JSON.parse(value);
		if (!Array.isArray(parsed)) {
			return {
				success: false,
				error:
					"adapterScope JSON must be an array of adapter IDs when not using 'primary' or 'all'.",
			};
		}

		const adapterIds = parsed.filter(
			(item): item is string =>
				typeof item === "string" && item.trim().length > 0,
		);
		if (adapterIds.length !== parsed.length) {
			return {
				success: false,
				error: "adapterScope array values must all be non-empty strings.",
			};
		}

		const deduped = [...new Set(adapterIds)];
		if (deduped.length === 0) {
			return {
				success: false,
				error: "adapterScope array must contain at least one adapter ID.",
			};
		}

		return {
			success: true,
			value: { mode: "ids", adapterIds: deduped, raw: value },
		};
	} catch {
		return {
			success: false,
			error:
				"adapterScope must be 'primary', 'all', or a JSON string array of adapter IDs.",
		};
	}
}

/**
 * Parse adapter scope from database string to typed value.
 */
export function parseAdapterScope(value: string | null): AdapterScope {
	const parsed = parseAdapterScopeStrict(value);
	if (!parsed.success) {
		throw new Error(parsed.error);
	}
	if (parsed.value.mode === "ids") return parsed.value.adapterIds;
	return parsed.value.mode;
}

/**
 * Serialize adapter scope for database storage
 */
export function serializeAdapterScope(scope: AdapterScope): string {
	if (scope === "all" || scope === "primary") return scope;
	return JSON.stringify(scope);
}
