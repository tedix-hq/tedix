/** Empty or invalid configuration keeps the shadow off. Both Workers check it. */
export function dispatchShadowOrganizations(bindings: object): string[] {
	const value = (bindings as { ORGANIZATION_DISPATCH_SHADOW?: string })
		.ORGANIZATION_DISPATCH_SHADOW;
	if (!value || value.length > 1024) return [];
	const ids = [...new Set(value.split(",").map((id) => id.trim()))].sort();
	return ids.length >= 2 &&
		ids.length <= 8 &&
		ids.every((id) => /^[\w-]{1,120}$/.test(id))
		? ids
		: [];
}

export interface DispatchShadowSummary {
	observedAt: string;
	generation: string;
	ready: number;
	dispatchable: number;
	due: number;
	saturated: number;
}

export interface DispatchShadowSampleInput {
	orgId: string;
	now: string;
	previous: DispatchShadowSummary | null;
}

export interface DispatchShadowSample {
	summary: DispatchShadowSummary | null;
	mismatches: number;
	truncated: boolean;
	restored: boolean;
	staleSummaryRefused: boolean;
	previousCandidatesRefused: number;
}

export interface OrganizationDispatchShadowRuntime {
	organizationDispatchShadowSample(
		input: DispatchShadowSampleInput,
	): Promise<DispatchShadowSample>;
}
