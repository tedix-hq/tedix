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
		label: "Needs you",
		description:
			"Decisions, approvals, questions and proposed work waiting for you.",
		search: { tab: "needs-you" },
	},
	{
		id: "decisions",
		label: "Decisions",
		description: "Decide what waits for you, one card at a time.",
		search: { tab: "needs-you", type: "decisions" },
	},
	{
		id: "approvals",
		label: "Approvals",
		description: "Work and actions waiting for you to approve.",
		search: { tab: "needs-you", type: "approvals" },
	},
	{
		id: "questions",
		label: "Questions",
		description: "Questions asked of you, by you and across the organization.",
		search: { tab: "needs-you", type: "questions" },
	},
	{
		id: "proposed",
		label: "Proposed work",
		description: "Work someone proposed: accept it, decline it or snooze it.",
		search: { tab: "needs-you", type: "proposed" },
	},
	{
		id: "in-progress",
		label: "Accepted",
		description:
			"Accepted tasks, including running, scheduled and stuck tasks.",
		search: { tab: "in-progress" },
	},
	{
		id: "planned",
		label: "Planned tasks",
		description: "Every accepted task with status, owner and priority.",
		search: { tab: "planned" },
	},
	{
		id: "projects",
		label: "Projects",
		description: "Every project with its open work and what needs you.",
		search: { tab: "planned", plan: "projects" },
	},
	{
		id: "goals",
		label: "Goals",
		description: "Every goal and the projects and work groups serving it.",
		search: { tab: "planned", plan: "goals" },
	},
	{
		id: "groups",
		label: "Work groups",
		description: "Bigger pieces of work that group several tasks.",
		search: { tab: "planned", plan: "groups" },
	},
	{
		id: "done",
		label: "Done",
		description: "Finished work, newest first.",
		search: { tab: "done" },
	},
];
