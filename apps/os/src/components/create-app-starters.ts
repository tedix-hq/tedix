import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type {
	OsBlueprintGalleryStarter,
	OsBlueprintWithVisibility,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import {
	RUNNER_SUPERVISOR_ENTRY,
	RunnerSupervisorConfigSchema,
} from "@tedix/api-contract/schemas/dispatcher-health";
import type { OsAppStarterSlot } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	type OsAppStarterApp,
	singleAppStarter,
} from "@tedix/api-contract/utils/os-app-starter";
import { appStarterSlots } from "@tedix/api-contract/utils/os-app-starter-slots";
import goalCheckInManifest from "@/runtime-apps/goal-check-in/manifest.json";
import goalCheckInClient from "@/runtime-apps/goal-check-in/client.js?raw";
import goalCheckInPace from "@/runtime-apps/goal-check-in/pace.js?raw";
import goalCheckInServer from "@/runtime-apps/goal-check-in/server.js?raw";
import goalCheckInReadme from "@/runtime-apps/goal-check-in/README.md?raw";

export type AppStarter = {
	/** The template's blueprint id, in this organization or in the shared gallery. */
	id: string;
	name: string;
	description: string | null;
	from?: "gallery" | "organization";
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

export const goalCheckInStarter: AppStarter = {
	id: "weekly-goal-check-in",
	name: goalCheckInManifest.config.settings.copy.title,
	description: goalCheckInManifest.description,
	app: {
		name: goalCheckInManifest.config.settings.copy.title,
		manifest: goalCheckInManifest,
		files: {
			"client.js": goalCheckInClient,
			"pace.js": goalCheckInPace,
			"server.js": goalCheckInServer,
			"README.md": goalCheckInReadme,
		},
	},
	slots: [],
};

function starterWithSlots(
	template: { id: string; name: string; description: string | null },
	app: OsAppStarterApp,
	declared: OsAppStarterSlot[],
	from: AppStarter["from"],
): AppStarter {
	return {
		id: template.id,
		name: template.name,
		description: template.description,
		from,
		app,
		slots: appStarterSlots(app, declared),
	};
}

export function appStarterFrom(
	blueprint: OsBlueprintWithVisibility,
	definition: OsBlueprintDefinition | undefined,
): AppStarter | null {
	const starter = definition ? singleAppStarter(definition) : null;
	return starter
		? starterWithSlots(
				blueprint,
				starter.app,
				starter.resources,
				"organization",
			)
		: null;
}

/** A shared gallery template, already checked by the server as a starter. */
export function galleryAppStarter(
	starter: OsBlueprintGalleryStarter,
): AppStarter {
	return starterWithSlots(starter, starter.app, starter.resources, "gallery");
}

export function starterDescription(starter: AppStarter) {
	return starter.app.manifest.description ?? starter.description;
}
