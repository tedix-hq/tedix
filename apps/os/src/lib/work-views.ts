import { germanCopy } from "@/shared/os-copy-de";
import type { WorkHomeSearch } from "@/lib/work-home-search";

/**
 * Every Work view a person can open on purpose: the four Work tabs and the
 * narrower lists inside them. ⌘K lists each one ("Go to …"); the Work page
 * shows them as tabs, so no view needs a route or menu of its own.
 */
export type WorkView = Readonly<{
	id: string;
	label: string;
	/** One plain sentence: what the person sees there. */
	description: string;
	search: WorkHomeSearch;
}>;

export const WORK_VIEWS: readonly WorkView[] = [
	{
		id: "needs-you",
		get label() {
			return germanCopy("Needs you", "Wartet auf dich");
		},
		get description() {
			return germanCopy(
				"Decisions, approvals, questions and proposed work waiting for you.",
				"Entscheidungen, Freigaben, Fragen und Aufgabenvorschläge, die auf dich warten.",
			);
		},
		search: { tab: "needs-you" },
	},
	{
		id: "decisions",
		get label() {
			return germanCopy("Decisions", "Entscheidungen");
		},
		get description() {
			return germanCopy(
				"Decide what waits for you, one card at a time.",
				"Bearbeite offene Entscheidungen Karte für Karte.",
			);
		},
		search: { tab: "needs-you", type: "decisions" },
	},
	{
		id: "approvals",
		get label() {
			return germanCopy("Approvals", "Freigaben");
		},
		get description() {
			return germanCopy(
				"Work and actions waiting for you to approve.",
				"Aufgaben und Aktionen, die du freigeben kannst.",
			);
		},
		search: { tab: "needs-you", type: "approvals" },
	},
	{
		id: "questions",
		get label() {
			return germanCopy("Questions", "Fragen");
		},
		get description() {
			return germanCopy(
				"Questions asked of you, by you and across the organization.",
				"Fragen an dich, von dir und aus der Organisation.",
			);
		},
		search: { tab: "needs-you", type: "questions" },
	},
	{
		id: "proposed",
		get label() {
			return germanCopy("Proposed work", "Vorgeschlagene Aufgaben");
		},
		get description() {
			return germanCopy(
				"Work someone proposed: accept it, decline it or snooze it.",
				"Nimm vorgeschlagene Aufgaben an, lehne sie ab oder stelle sie zurück.",
			);
		},
		search: { tab: "needs-you", type: "proposed" },
	},
	{
		id: "in-progress",
		get label() {
			return germanCopy("Accepted", "Angenommen");
		},
		get description() {
			return germanCopy(
				"Accepted tasks, including running, scheduled and stuck tasks.",
				"Angenommene Aufgaben, die laufen, geplant sind oder nicht weiterkommen.",
			);
		},
		search: { tab: "in-progress" },
	},
	{
		id: "planned",
		get label() {
			return germanCopy("Planned tasks", "Geplante Aufgaben");
		},
		get description() {
			return germanCopy(
				"Every accepted task with status, owner and priority.",
				"Alle angenommenen Aufgaben mit Status, Zuständigkeit und Priorität.",
			);
		},
		search: { tab: "planned" },
	},
	{
		id: "projects",
		get label() {
			return germanCopy("Projects", "Projekte");
		},
		get description() {
			return germanCopy(
				"Every project with its open work and what needs you.",
				"Alle Projekte mit offenen Aufgaben und Anfragen an dich.",
			);
		},
		search: { tab: "planned", plan: "projects" },
	},
	{
		id: "goals",
		get label() {
			return germanCopy("Goals", "Ziele");
		},
		get description() {
			return germanCopy(
				"Every goal and the projects and work groups serving it.",
				"Alle Ziele mit den zugehörigen Projekten und Aufgabengruppen.",
			);
		},
		search: { tab: "planned", plan: "goals" },
	},
	{
		id: "groups",
		get label() {
			return germanCopy("Work groups", "Aufgabengruppen");
		},
		get description() {
			return germanCopy(
				"Bigger pieces of work that group several tasks.",
				"Größere Vorhaben, die mehrere Aufgaben bündeln.",
			);
		},
		search: { tab: "planned", plan: "groups" },
	},
	{
		id: "done",
		get label() {
			return germanCopy("Done", "Erledigt");
		},
		get description() {
			return germanCopy(
				"Finished work, newest first.",
				"Abgeschlossene Aufgaben, neueste zuerst.",
			);
		},
		search: { tab: "done" },
	},
];
