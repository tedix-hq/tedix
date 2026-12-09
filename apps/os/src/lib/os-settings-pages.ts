export const ACCOUNT_SETTINGS_PATH = "/account/settings";

export const SETTINGS_PAGES = {
	preferences: {
		label: "Preferences",
		description: "Manage your profile, appearance, language, and time zone.",
	},
	notifications: {
		label: "Notifications",
		description: "Choose how Tedix notifies you in this browser or app.",
	},
	organizations: {
		label: "Organizations",
		description:
			"Manage your organization memberships and personal agent contributions.",
	},
	workspace: {
		label: "Organization overview",
		description: "Review access and services for the current organization.",
	},
	routing: {
		label: "Routing",
		description:
			"Choose which AI providers and models your organization uses, and what to try when one is unavailable.",
	},
	models: {
		label: "Providers",
		description:
			"Choose which providers and models your organization uses for chat and coding, add your own keys, and set spend limits.",
	},
	"connected-agents": {
		label: "Connected agents",
		description:
			"Review the agents and tools that connect to this organization.",
	},
	"this-mac": {
		label: "This Mac",
		description:
			"Manage Tedix access, tasks, startup, and updates on this Mac.",
	},
	"coding-tools": {
		label: "Agents",
		description:
			"Connect agents on this Mac and choose which ones can take tasks.",
	},
} as const;

export type SettingsPageId = keyof typeof SETTINGS_PAGES;

export function settingsPagePath(page: SettingsPageId) {
	return page === "preferences"
		? ACCOUNT_SETTINGS_PATH
		: (`${ACCOUNT_SETTINGS_PATH}/${page}` as const);
}

export function isSettingsPageId(value: string): value is SettingsPageId {
	return Object.hasOwn(SETTINGS_PAGES, value);
}

export function isDeviceSettingsPage(page: SettingsPageId) {
	return page === "this-mac" || page === "coding-tools";
}
