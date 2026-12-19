/**
 * Canonical, order-independent serialization of a component map for diffing.
 * Two component sets are equal iff this string is equal. Sorting the keys makes
 * the comparison insensitive to record insertion order.
 */
function serializeComponents(components: Record<string, string>): string {
	const keys = Object.keys(components).sort();
	return JSON.stringify(keys.map((k) => [k, components[k]]));
}

export function componentsEqual(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	return serializeComponents(a) === serializeComponents(b);
}

export interface HarnessComponentDiff {
	component: string;
	base: string | null;
	candidate: string | null;
	status: "added" | "removed" | "changed";
}

export function diffHarnessComponents(
	base: Record<string, string>,
	candidate: Record<string, string>,
): HarnessComponentDiff[] {
	const keys = [
		...new Set([...Object.keys(base), ...Object.keys(candidate)]),
	].sort();
	const diffs: HarnessComponentDiff[] = [];
	for (const component of keys) {
		const baseValue = base[component];
		const candidateValue = candidate[component];
		if (baseValue === candidateValue) continue;
		diffs.push({
			component,
			base: baseValue ?? null,
			candidate: candidateValue ?? null,
			status:
				baseValue === undefined
					? "added"
					: candidateValue === undefined
						? "removed"
						: "changed",
		});
	}
	return diffs;
}
