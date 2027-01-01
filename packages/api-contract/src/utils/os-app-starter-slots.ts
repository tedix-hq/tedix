import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsAppStarterSlot,
	OsWorkspaceResource,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import type { OsAppStarterApp } from "@tedix/api-contract/utils/os-app-starter";

/** App-owned files start empty and are never linked to an existing file. */
export function starterPrivateOutputSlots(manifest: OsGadgetManifest) {
	if (manifest.entry !== "tedix:runtime/v1") return [];
	return [
		manifest.config?.privateOutputSlots,
		manifest.config?.privateDocumentSlots,
	].flatMap((slots) =>
		Array.isArray(slots)
			? slots.filter((slot): slot is string => typeof slot === "string")
			: [],
	);
}

export function starterPrivateOutputKind(
	manifest: OsGadgetManifest,
	slot: string,
) {
	const documents = manifest.config?.privateDocumentSlots;
	return Array.isArray(documents) && documents.includes(slot)
		? "document"
		: "sheet";
}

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

/** The workspace's own link to one sheet, whether active or removed. */
export const isSheetLink = (resource: OsWorkspaceResource, sheetId: string) =>
	isSheetResource(resource) &&
	resource.connectionScope === "tenant" &&
	!resource.connectionInstanceId &&
	resource.providerResourceId === sheetId;

function sentence(slot: string) {
	const words = slot.replaceAll("_", " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Every slot a starter app reads: the declared ones, then any it is granted. */
export function appStarterSlots(
	app: OsAppStarterApp,
	declared: readonly OsAppStarterSlot[],
): OsAppStarterSlot[] {
	const slots = declared.map(({ slot, label, resourceType = "output" }) => ({
		slot,
		label,
		resourceType,
	}));
	for (const grant of app.manifest.resourceGrants ?? [])
		if (!slots.some(({ slot }) => slot === grant.slot))
			slots.push({
				slot: grant.slot,
				label: sentence(grant.slot),
				resourceType: "output",
			});
	return slots;
}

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
					: (key === "privateOutputSlots" || key === "privateDocumentSlots") &&
						  Array.isArray(entry)
						? entry.map((slot) => slots.get(slot) ?? slot)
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

/** The template's own slot name when it is free, otherwise the next numbered one. */
export function freeSlot(preferred: string, taken: ReadonlySet<string>) {
	if (!taken.has(preferred)) return preferred;
	for (let suffix = 2; ; suffix += 1) {
		const ending = `_${suffix}`;
		const candidate = preferred.slice(0, 120 - ending.length) + ending;
		if (!taken.has(candidate)) return candidate;
	}
}

/** Points a remapped app at the linked Work area it shows. */
export function withProjectSlot(
	manifest: OsGadgetManifest,
	area: { slot: string; projectId: string; baseUrl: string },
): OsGadgetManifest {
	const settings = manifest.config?.settings;
	return {
		...manifest,
		config: {
			version: 1,
			...manifest.config,
			settings: {
				...(settings && typeof settings === "object" && !Array.isArray(settings)
					? settings
					: {}),
				...area,
			},
		},
	};
}
