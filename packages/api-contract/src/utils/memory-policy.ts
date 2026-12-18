import {
	MEMORY_POLICY_DEFAULTS,
	MEMORY_POLICY_FIELDS,
	MEMORY_POLICY_LAYERS,
	MemoryPolicySchema,
	type MemoryPolicy,
	type MemoryPolicyField,
	type MemoryPolicyLayer,
	type MemoryPolicyOverrides,
	type MemoryPolicySource,
} from "../schemas/memory-policy";

export interface MemoryPolicyLayerState {
	layer: MemoryPolicyLayer;
	overrides: MemoryPolicyOverrides;
}

/**
 * Fields where the stricter value wins whatever layer sets it, so a
 * workspace or tedi cannot loosen what its organization requires.
 */
const STRICT_VALUE: Partial<Record<MemoryPolicyField, boolean>> = {
	learnFromRunReports: false,
	learnFromOwnerChat: false,
	reviewRunReports: true,
	reviewOwnerChat: true,
};

/** Keep only stored fields that still pass the platform's bounds. */
export function sanitizeMemoryPolicyOverrides(
	raw: unknown,
): MemoryPolicyOverrides {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const shape = MemoryPolicySchema.shape;
	const clean: Record<string, unknown> = {};
	for (const field of MEMORY_POLICY_FIELDS) {
		if (!(field in raw)) continue;
		const parsed = shape[field].safeParse(
			(raw as Record<string, unknown>)[field],
		);
		if (parsed.success) clean[field] = parsed.data;
	}
	return clean as MemoryPolicyOverrides;
}

/**
 * Platform defaults, then organization, workspace and tedi overrides.
 * Later layers override earlier ones, except that exclusions accumulate and
 * learning sources and review requirements keep the strictest setting.
 */
export function resolveMemoryPolicy(layers: MemoryPolicyLayerState[]): {
	policy: MemoryPolicy;
	sources: Record<MemoryPolicyField, MemoryPolicySource[]>;
} {
	const ordered = MEMORY_POLICY_LAYERS.flatMap((layer) =>
		layers
			.filter((state) => state.layer === layer)
			.map((state) => ({
				layer,
				overrides: sanitizeMemoryPolicyOverrides(state.overrides),
			})),
	);
	const policy = { ...MEMORY_POLICY_DEFAULTS } as Record<string, unknown>;
	const sources = {} as Record<MemoryPolicyField, MemoryPolicySource[]>;
	for (const field of MEMORY_POLICY_FIELDS) {
		const setters = ordered.filter(
			(state) => state.overrides[field] !== undefined,
		);
		sources[field] = ["platform"];
		if (field === "extraExclusions") {
			const contributing = setters.filter(
				(state) => state.overrides.extraExclusions!.length > 0,
			);
			policy[field] = [
				...new Set(
					contributing.flatMap((state) => state.overrides.extraExclusions!),
				),
			];
			if (contributing.length)
				sources[field] = contributing.map((state) => state.layer);
			continue;
		}
		const strict = STRICT_VALUE[field];
		const winner =
			(strict === undefined
				? undefined
				: setters.find((state) => state.overrides[field] === strict)) ??
			setters.at(-1);
		if (!winner) continue;
		policy[field] = winner.overrides[field];
		sources[field] = [winner.layer];
	}
	const resolved = policy as MemoryPolicy;
	if (resolved.minLessonChars > resolved.maxLessonChars)
		resolved.minLessonChars = resolved.maxLessonChars;
	return { policy: resolved, sources };
}

/** Why a resolved policy cannot be saved, or null when it can. */
export function memoryPolicyProblem(
	layers: MemoryPolicyLayerState[],
): string | null {
	const raw = { ...MEMORY_POLICY_DEFAULTS } as MemoryPolicy;
	for (const layer of MEMORY_POLICY_LAYERS)
		for (const state of layers.filter((entry) => entry.layer === layer))
			Object.assign(raw, sanitizeMemoryPolicyOverrides(state.overrides));
	return raw.minLessonChars > raw.maxLessonChars
		? `The shortest lesson (${raw.minLessonChars} characters) must not be longer than the longest (${raw.maxLessonChars}).`
		: null;
}
