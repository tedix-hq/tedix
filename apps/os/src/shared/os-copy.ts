import { ACTIVITY_COPY } from "@/shared/os-copy-activity";
import { CHAT_COPY } from "@/shared/os-copy-chat";
import { DECISIONS_COPY } from "@/shared/os-copy-decisions";
import { NAVIGATION_COPY } from "@/shared/os-copy-navigation";
import { WORK_COPY } from "@/shared/os-copy-work";
import { WORKSPACE_COPY } from "@/shared/os-copy-workspace";
import { SPANISH_FEED_DECK_COPY } from "@/shared/os-copy-es";
import { readOsLocale as osLocale } from "@/shared/os-locale";

/** Generic OS wording. Names and tenant-specific content come from records. */
const ENGLISH_COPY = {
	...ACTIVITY_COPY,
	...CHAT_COPY,
	...DECISIONS_COPY,
	...NAVIGATION_COPY,
	...WORK_COPY,
	...WORKSPACE_COPY,
	notebookSubjects: ["Answers", "Git", "Deploys", "Work", "Agents"],
	weekdays: [
		"Sunday",
		"Monday",
		"Tuesday",
		"Wednesday",
		"Thursday",
		"Friday",
		"Saturday",
	],
} as const;

/** Resolve at render time so loading or changing personal preferences updates copy. */
export const OS_COPY = {
	...ENGLISH_COPY,
	get work() {
		return osLocale().startsWith("es")
			? { ...ENGLISH_COPY.work, ...SPANISH_FEED_DECK_COPY.work }
			: ENGLISH_COPY.work;
	},
	get navigation() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.navigation
			: ENGLISH_COPY.navigation;
	},
	get navigationGroups() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.navigationGroups
			: ENGLISH_COPY.navigationGroups;
	},
	get workHome() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.workHome
			: ENGLISH_COPY.workHome;
	},
	get feedDeckVisual() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.feedDeckVisual
			: ENGLISH_COPY.feedDeckVisual;
	},
	get decisionDeck() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.decisionDeck
			: ENGLISH_COPY.decisionDeck;
	},
	get learning() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.learning
			: ENGLISH_COPY.learning;
	},
	get workspace() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.workspace
			: ENGLISH_COPY.workspace;
	},
	get feed() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_COPY.feed
			: ENGLISH_COPY.feed;
	},
};
