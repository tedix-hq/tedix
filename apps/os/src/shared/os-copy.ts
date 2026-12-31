import { ACTIVITY_COPY } from "@/shared/os-copy-activity";
import { CHAT_COPY } from "@/shared/os-copy-chat";
import { DECISIONS_COPY } from "@/shared/os-copy-decisions";
import {
	SPANISH_DECISION_DECK_COPY,
	SPANISH_FEED_DECK_VISUAL_COPY,
	SPANISH_LEARNING_COPY,
} from "@/shared/os-copy-es-decisions";
import { SPANISH_FEED_COPY } from "@/shared/os-copy-es-feed";
import {
	SPANISH_NAVIGATION_COPY,
	SPANISH_NAVIGATION_GROUPS,
} from "@/shared/os-copy-es-navigation";
import {
	SPANISH_WORK_COPY,
	SPANISH_WORK_HOME_COPY,
} from "@/shared/os-copy-es-work";
import { SPANISH_WORKSPACE_COPY } from "@/shared/os-copy-es-workspace";
import { NAVIGATION_COPY } from "@/shared/os-copy-navigation";
import { WORK_COPY } from "@/shared/os-copy-work";
import { WORKSPACE_COPY } from "@/shared/os-copy-workspace";
import { readOsLocale as osLocale } from "@/shared/os-locale";
import { isGermanOsLocale } from "@/shared/os-copy-de";
import { GERMAN_FEED_COPY } from "@/shared/os-copy-de-feed";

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
			? { ...ENGLISH_COPY.work, ...SPANISH_WORK_COPY }
			: ENGLISH_COPY.work;
	},
	get navigation() {
		return osLocale().startsWith("es")
			? SPANISH_NAVIGATION_COPY
			: ENGLISH_COPY.navigation;
	},
	get navigationGroups() {
		return osLocale().startsWith("es")
			? SPANISH_NAVIGATION_GROUPS
			: ENGLISH_COPY.navigationGroups;
	},
	get workHome() {
		return osLocale().startsWith("es")
			? SPANISH_WORK_HOME_COPY
			: ENGLISH_COPY.workHome;
	},
	get feedDeckVisual() {
		return osLocale().startsWith("es")
			? SPANISH_FEED_DECK_VISUAL_COPY
			: ENGLISH_COPY.feedDeckVisual;
	},
	get decisionDeck() {
		return osLocale().startsWith("es")
			? SPANISH_DECISION_DECK_COPY
			: ENGLISH_COPY.decisionDeck;
	},
	get learning() {
		return osLocale().startsWith("es")
			? SPANISH_LEARNING_COPY
			: ENGLISH_COPY.learning;
	},
	get workspace() {
		return osLocale().startsWith("es")
			? SPANISH_WORKSPACE_COPY
			: ENGLISH_COPY.workspace;
	},
	get feed() {
		if (isGermanOsLocale()) return GERMAN_FEED_COPY;
		return osLocale().startsWith("es") ? SPANISH_FEED_COPY : ENGLISH_COPY.feed;
	},
};
