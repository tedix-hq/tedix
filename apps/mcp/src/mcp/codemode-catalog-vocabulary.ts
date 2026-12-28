/**
 * Everyday words for the things Tedix's own tools name differently. A person
 * asks for a task; the tool is `list_work_items`. These apply to platform rows
 * only, so "task" never matches another app's `work_item`.
 *
 * Use tool-name spelling: `work_item` covers both words of a tool name.
 */
const PLATFORM_WORDS: Readonly<Record<string, readonly string[]>> = {
	agent: ["tedi"],
	chat: ["conversation"],
	defined: ["definition"],
	doc: ["output"],
	document: ["output"],
	done: ["complete"],
	file: ["resource"],
	happened: ["event", "history"],
	organization: ["org"],
	presentation: ["output"],
	ready: ["readiness"],
	request: ["interaction"],
	sent: ["outbox"],
	spreadsheet: ["sheet"],
	task: ["work_item"],
	team: ["organization"],
	teammate: ["member"],
	website: ["site"],
	who: ["member", "collaborator"],
};

const READS = "list|get|read|search|find";

/**
 * The verbs a tool name may lead with for each verb a person uses. The verb
 * separates a lookup from a mutation when both describe the same objects.
 */
const ACTION_NAMES = new Map<string, RegExp>(
	Object.entries({
		show: READS,
		see: READS,
		view: READS,
		look: READS,
		find: "search|list|find",
		check: `${READS}|check|inspect`,
		open: `${READS}|open`,
		make: "create|add",
		new: "create|add",
		start: "start|create",
		leave: "leave|add|create",
		invite: "invite|add",
		change: "update|set|patch|edit",
		edit: "edit|update|patch",
		remove: "remove|delete",
		delete: "delete|remove",
		download: "download|export",
		copy: "copy|duplicate",
		duplicate: "duplicate|copy",
	}).map(([word, verbs]) => [word, new RegExp(`^(?:${verbs})_`)]),
);

export function platformWords(term: string): readonly string[] {
	const singular = term.endsWith("s") ? term.slice(0, -1) : term;
	return (
		(Object.hasOwn(PLATFORM_WORDS, term) && PLATFORM_WORDS[term]) ||
		(Object.hasOwn(PLATFORM_WORDS, singular) && PLATFORM_WORDS[singular]) ||
		[]
	);
}

/**
 * Words in connected apps' names that people also use for Tedix's own things:
 * "show shared drive files" need not mean Google Drive.
 */
const SHARED_WORDS = new Set([
	"calendar",
	"docs",
	"drive",
	"mail",
	"project",
	"search",
	"sheets",
	"slides",
]);

/** Whether a word is ordinary speech rather than the name of an app. */
export function isEverydayWord(word: string): boolean {
	return (
		ACTION_NAMES.has(word) ||
		SHARED_WORDS.has(word) ||
		platformWords(word).length > 0
	);
}

/** Whether a tool name leads with the action, or a verb that means the same. */
export function leadsWithAction(toolName: string, action: string): boolean {
	return (
		(toolName.startsWith(action) && toolName[action.length] === "_") ||
		(ACTION_NAMES.get(action)?.test(toolName) ?? false)
	);
}
