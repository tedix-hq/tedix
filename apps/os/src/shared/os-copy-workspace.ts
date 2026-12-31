import { germanCopy } from "@/shared/os-copy-de";
export const WORKSPACE_COPY = {
	slideFontFamilies: [
		["Inter", "Inter, sans-serif"],
		["Space Grotesk", "Space Grotesk, sans-serif"],
		["DM Sans", "DM Sans, sans-serif"],
		["IBM Plex Sans", "IBM Plex Sans, sans-serif"],
		["Manrope", "Manrope, sans-serif"],
		["Playfair Display", "Playfair Display, serif"],
		["Merriweather", "Merriweather, serif"],
		["JetBrains Mono", "JetBrains Mono, monospace"],
	],
	workspace: {
		get allWorkspaces() {
			return germanCopy("All workspaces", "Alle Arbeitsbereiche");
		},
		get overview() {
			return germanCopy("Overview", "Übersicht");
		},
	},
	/** What archiving or permanently deleting a workspace does, in plain words. */
	workspaceLifecycle: {
		archiveStops: [
			"It's hidden from Workspaces.",
			"Its share and invite links stop working, and its apps stop running.",
		],
		archiveKeeps: ["Its documents, apps, files and chats, with their history."],
		deleteRemoves: [
			"The workspace, its member list and its invite links",
			"Its apps, with every saved version",
			"Its documents, sheets and slides, with every saved version",
			"Its uploaded files and its links to connected accounts, skills and Work projects",
		],
		deleteKeeps: [
			"Chats. They stay in your chat history.",
			"The skills, schedules and Work projects themselves",
			"Run history and the activity log",
		],
	},
} as const;
