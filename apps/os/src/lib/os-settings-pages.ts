import { computer } from "@/lib/this-computer";
export const ACCOUNT_SETTINGS_PATH = "/account/settings";

export const SETTINGS_PAGES = {
	preferences: {
		label: "Preferences",
		description:
			"Manage your profile, appearance, language, time zone, and saved sign-ins.",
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
			"Decide which agent handles each kind of task, and what to try when one is unavailable.",
	},
	models: {
		label: "Providers",
		description:
			"Choose models for your organization, manage agent access, and set monthly spending limits.",
	},
	"connected-agents": {
		label: "Connected agents",
		description:
			"Review the agents and tools that connect to this organization.",
	},
	"this-mac": {
		label: `This ${computer}`,
		description: `Manage Tedix access, tasks, startup, and updates on this ${computer}.`,
	},
	"coding-tools": {
		label: "Agents",
		description: `Connect agents on this ${computer} and choose which ones can take tasks.`,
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
