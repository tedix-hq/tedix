import { SPANISH_FEED_DECK_COPY } from "@/shared/os-copy-es";
import { readOsLocale as osLocale } from "@/shared/os-locale";

export function navigationDescription(
	id: keyof typeof SPANISH_FEED_DECK_COPY.navigationDescriptions,
	english: string,
): string {
	return osLocale().startsWith("es")
		? SPANISH_FEED_DECK_COPY.navigationDescriptions[id]
		: english;
}

export const NAVIGATION_COPY = {
	navigation: {
		home: "Home",
		inbox: "Inbox",
		work: "Work",
		chat: "Chat",
		workspaces: "Workspaces",
		outputs: "Files",
		team: "Team",
		skills: "Skills",
		gateways: "Apps",
		connections: "Connections",
		computers: "Computers",
		sites: "Sites",
		brain: "Brain",
		blueprints: "Templates",
		widget: "Website chat",
		audit: "Activity log",
		compute: "Usage & billing",
		install: "Set up this computer",
		settings: "Settings",
		usage: "Usage",
		billing: "Billing",
		personalSettings: "Personal settings",
		signOut: "Sign out",
	},
	navigationGroups: {
		work: "Your work",
		team: "Team",
		connect: "Connect",
		manage: "Manage",
	},
	routePending: {
		loading: "Loading Tedix OS…",
	},
	sampleData: {
		label: "Sample data",
		description:
			"Fictional company for trials and demos. Sending and scheduling are switched off.",
	},
} as const;
