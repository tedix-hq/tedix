import {
	sheetColumnMatch,
	type StarterColumn,
} from "@/lib/app-starter-columns";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsAppStarterSlot,
	OsWorkspaceResource,
} from "@tedix/api-contract/schemas/os-workspace-resources";

export const isSheetResource = (resource: {
	providerId: string;
	resourceType: string;
}) => resource.providerId === "tedix" && resource.resourceType === "output";

export const isLinkedArea = (resource: OsWorkspaceResource) =>
	resource.status === "active" &&
	resource.providerId === "tedix" &&
	resource.resourceType === "project" &&
	resource.connectionScope === "tenant" &&
	!resource.connectionInstanceId;

/**
 * Points an app's grants and settings at the workspace slots chosen for it.
 * Settings name a slot under the key `slot` or a key ending in `Slot`, the
 * convention every sheet-reading app config uses; other values stay as they
 * are, so a column that happens to share a slot's name is never rewritten.
 */
export function remapManifestSlots(
	manifest: OsGadgetManifest,
	slots: ReadonlyMap<string, string>,
): OsGadgetManifest {
	const rename = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(rename);
		if (!value || typeof value !== "object") return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				(key === "slot" || key.endsWith("Slot")) &&
				typeof entry === "string" &&
				slots.has(entry)
					? slots.get(entry)
					: rename(entry),
			]),
		);
	};
	return {
		...manifest,
		...(manifest.resourceGrants
			? {
					resourceGrants: manifest.resourceGrants.map((grant) => ({
						...grant,
						slot: slots.get(grant.slot) ?? grant.slot,
					})),
				}
			: {}),
		...(manifest.config === undefined
			? {}
			: { config: rename(manifest.config) as OsGadgetManifest["config"] }),
	};
}

/**
 * The sheet each slot of a starter reads unless the person picks another: the
 * workspace sheet that has the most of the columns the starter reads, each
 * sheet for one slot only. A slot no sheet fits stays unconnected.
 */
export function suggestedSheets(
	slots: readonly Pick<OsAppStarterSlot, "slot" | "label">[],
	columns: ReadonlyMap<string, readonly StarterColumn[]>,
	sheetHeaders: ReadonlyMap<string, ReadonlySet<string>>,
) {
	const suggested = new Map<string, string>();
	const used = new Set<string>();
	for (const { slot } of slots) {
		const wanted = columns.get(slot);
		let best = 0;
		for (const [sheetId, headers] of wanted ? sheetHeaders : []) {
			const match = used.has(sheetId) ? 0 : sheetColumnMatch(wanted!, headers);
			if (match <= best) continue;
			best = match;
			suggested.set(slot, sheetId);
		}
		const sheetId = suggested.get(slot);
		if (sheetId) used.add(sheetId);
	}
	return suggested;
}

/** The template's own slot name when it is free, otherwise the next numbered one. */
export function freeSlot(preferred: string, taken: ReadonlySet<string>) {
	if (!taken.has(preferred)) return preferred;
	for (let suffix = 2; ; suffix += 1) {
		const ending = `_${suffix}`;
		const candidate = preferred.slice(0, 120 - ending.length) + ending;
		if (!taken.has(candidate)) return candidate;
	}
}
