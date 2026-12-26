import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type {
	OsBlueprintGalleryStarter,
	OsBlueprintWithVisibility,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import {
	RUNNER_SUPERVISOR_ENTRY,
	RunnerSupervisorConfigSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import type { OsAppStarterSlot } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	type OsAppStarterApp,
	singleAppStarter,
} from "@tedix/api-contract/utils/os-app-starter";

export type AppStarter = {
	/** The template's blueprint id, in this organization or in the shared gallery. */
	id: string;
	name: string;
	description: string | null;
	app: OsAppStarterApp;
	slots: OsAppStarterSlot[];
};

export const hostAgentStarter: AppStarter = {
	id: RUNNER_SUPERVISOR_ENTRY,
	name: "Host agent",
	description:
		"See when agents start work, which tools they use and how providers are performing.",
	app: {
		name: "Host agent",
		manifest: {
			entry: RUNNER_SUPERVISOR_ENTRY,
			capabilities: [],
			config: RunnerSupervisorConfigSchema.parse(undefined),
		},
	},
	slots: [],
};

function starterWithSlots(
	template: { id: string; name: string; description: string | null },
	app: OsAppStarterApp,
	declared: OsAppStarterSlot[],
): AppStarter {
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
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		app,
		slots,
	};
}

export function appStarterFrom(
	blueprint: OsBlueprintWithVisibility,
	definition: OsBlueprintDefinition | undefined,
): AppStarter | null {
	const starter = definition ? singleAppStarter(definition) : null;
	return starter
		? starterWithSlots(blueprint, starter.app, starter.resources)
		: null;
}

/** A shared gallery template, already checked by the server as a starter. */
export function galleryAppStarter(
	starter: OsBlueprintGalleryStarter,
): AppStarter {
	return starterWithSlots(starter, starter.app, starter.resources);
}

/**
 * Gallery templates this organization already has: its own published ones
 * and the ones they were copied from. Those show once, as the local copy.
 */
export function ownTemplateIds(blueprints: OsBlueprintWithVisibility[]) {
	const ids = new Set<string>();
	for (const blueprint of blueprints) {
		ids.add(blueprint.id);
		for (const ancestor of blueprint.lineage?.chain ?? [])
			ids.add(ancestor.blueprintId);
	}
	return ids;
}

function sentence(slot: string) {
	const words = slot.replaceAll("_", " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Built-in apps open instantly; runtime apps build their code first. */
export function starterOrder(left: AppStarter, right: AppStarter) {
	const rank = (starter: AppStarter) =>
		starter.app.manifest.entry === CATALOG_SURFACE_ENTRY ? 0 : 1;
	return rank(left) - rank(right) || left.name.localeCompare(right.name);
}
