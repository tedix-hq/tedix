/**
 * Tenant-authored labels published in `app_tools.invocation_status`.
 * `invoking` appears while the tool runs; `invoked` appears after it answers.
 */
export interface TenantToolLabel {
	invoking?: string;
	invoked?: string;
}

/** Tool id → the tenant's own words for it. */
export type TenantToolLabels = Record<string, TenantToolLabel>;

const MAX_LABEL = 64;

function readLabel(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, MAX_LABEL) : null;
}

/**
 * Match the exact tool id first, then the last segment of a namespaced name
 * (`acme.search_orders` or `acme__search_orders`). Without a tenant-authored
 * label, the renderer uses generic copy so internal tool names stay hidden.
 */
export function resolveToolLabel(
	labels: TenantToolLabels | undefined,
	toolName: string | undefined,
): TenantToolLabel | null {
	if (!labels || !toolName) return null;
	const candidate =
		labels[toolName] ?? labels[toolName.replace(/^.*(?:\.|__)/, "")];
	if (!candidate || typeof candidate !== "object") return null;
	const invoking = readLabel(candidate.invoking);
	const invoked = readLabel(candidate.invoked);
	if (!invoking && !invoked) return null;
	return {
		...(invoking ? { invoking } : {}),
		...(invoked ? { invoked } : {}),
	};
}
