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
import { OsGadgetManifestWriteSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	type OsAppStarterApp,
	singleAppStarter,
} from "@tedix/api-contract/utils/os-app-starter";
import { appStarterSlots } from "@tedix/api-contract/utils/os-app-starter-slots";
import bookingsClient from "@/runtime-apps/bookings/client.js?raw";
import bookingsManifest from "@/runtime-apps/bookings/manifest.json";
import bookingsReadme from "@/runtime-apps/bookings/README.md?raw";
import bookingsServer from "@/runtime-apps/bookings/server.js?raw";
import goalCheckInManifest from "@/runtime-apps/goal-check-in/manifest.json";
import goalCheckInClient from "@/runtime-apps/goal-check-in/client.js?raw";
import goalCheckInPace from "@/runtime-apps/goal-check-in/pace.js?raw";
import goalCheckInServer from "@/runtime-apps/goal-check-in/server.js?raw";
import goalCheckInReadme from "@/runtime-apps/goal-check-in/README.md?raw";
import requestFormClient from "@/runtime-apps/request-form/client.js?raw";
import requestFormManifest from "@/runtime-apps/request-form/manifest.json";
import requestFormReadme from "@/runtime-apps/request-form/README.md?raw";
import requestFormServer from "@/runtime-apps/request-form/server.js?raw";
import teamVoteClient from "@/runtime-apps/team-vote/client.js?raw";
import teamVoteManifest from "@/runtime-apps/team-vote/manifest.json";
import teamVotePreview from "@/runtime-apps/team-vote/preview.json?raw";
import teamVoteReadme from "@/runtime-apps/team-vote/README.md?raw";
import teamVoteServer from "@/runtime-apps/team-vote/server.js?raw";
import quarterCloseClient from "@/runtime-apps/quarter-close/client.js?raw";
import quarterCloseManifest from "@/runtime-apps/quarter-close/manifest.json";
import quarterCloseReadme from "@/runtime-apps/quarter-close/README.md?raw";
import quarterCloseServer from "@/runtime-apps/quarter-close/server.js?raw";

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

export const quarterCloseStarter: AppStarter = {
	id: "quarter-close",
	name: quarterCloseManifest.config.settings.copy.title,
	description: quarterCloseManifest.description,
	app: {
		name: quarterCloseManifest.config.settings.copy.title,
		manifest: OsGadgetManifestWriteSchema.parse(quarterCloseManifest),
		files: {
			"client.js": quarterCloseClient,
			"server.js": quarterCloseServer,
			"README.md": quarterCloseReadme,
		},
	},
	slots: [],
};

/** Its sheet is chosen when it is added; see `add-request-form.ts`. */
export const requestFormStarter: AppStarter = {
	id: "request-form",
	name: "Request form",
	description: requestFormManifest.description,
	app: {
		name: "Request form",
		manifest: OsGadgetManifestWriteSchema.parse(requestFormManifest),
		files: {
			"client.js": requestFormClient,
			"server.js": requestFormServer,
			"README.md": requestFormReadme,
		},
	},
	slots: [],
};

export const bookingsStarter: AppStarter = {
	id: "bookings",
	name: bookingsManifest.config.settings.copy.title,
	description: bookingsManifest.description,
	app: {
		name: bookingsManifest.config.settings.copy.title,
		manifest: OsGadgetManifestWriteSchema.parse(bookingsManifest),
		files: {
			"client.js": bookingsClient,
			"server.js": bookingsServer,
			"README.md": bookingsReadme,
		},
	},
	slots: [],
};

export const teamVoteStarter: AppStarter = {
	id: "team-vote",
	name: teamVoteManifest.config.settings.copy.title,
	description: teamVoteManifest.description,
	app: {
		name: teamVoteManifest.config.settings.copy.title,
		manifest: OsGadgetManifestWriteSchema.parse(teamVoteManifest),
		files: {
			"client.js": teamVoteClient,
			"server.js": teamVoteServer,
			"preview.json": teamVotePreview,
			"README.md": teamVoteReadme,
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
