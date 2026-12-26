import { WORK_OVERVIEW, WORK_VERB_HELP } from "./work-help";

function editDistance(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const dist = Array.from({ length: rows }, (_, i) =>
		Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
	);
	for (let i = 1; i < rows; i++) {
		for (let j = 1; j < cols; j++) {
			dist[i]![j] = Math.min(
				dist[i - 1]![j]! + 1,
				dist[i]![j - 1]! + 1,
				dist[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
	}
	return dist[rows - 1]![cols - 1]!;
}

export function suggestWorkVerbs(
	verbs: readonly string[],
	input: string,
	max = 3,
): string[] {
	const lowered = input.toLowerCase();
	return (
		verbs
			.map((verb) => ({ verb, distance: editDistance(lowered, verb) }))
			// Allow one extra edit in longer verbs, and accept partial verb names.
			.filter(
				({ verb, distance }) =>
					distance <= (verb.length >= 7 ? 3 : 2) ||
					(lowered.length >= 3 && verb.startsWith(lowered)),
			)
			.sort((a, b) => a.distance - b.distance)
			.slice(0, max)
			.map(({ verb }) => verb)
	);
}

export function unknownWorkVerb(verb: string, verbs: readonly string[]): Error {
	const nearest = suggestWorkVerbs(verbs, verb);
	const hint = nearest.length ? ` Did you mean ${nearest.join(", ")}?` : "";
	return new Error(`Unknown work verb "${verb}".${hint}`);
}

export function workHelp(topic: string, verbs: readonly string[]): string {
	if (!topic || topic === "help") return workUsage();
	if (!verbs.includes(topic)) throw unknownWorkVerb(topic, verbs);
	return workUsage(topic);
}

/** One verb's own help, or the short map of every verb. */
export function workUsage(verb?: string): string {
	if (!verb || verb === "help") return WORK_OVERVIEW;
	const own = Object.hasOwn(WORK_VERB_HELP, verb)
		? WORK_VERB_HELP[verb]
		: undefined;
	if (own) return own;
	// The remaining verbs take the tool's own input as JSON.
	return `Usage: tedix work ${verb} [<id>] --input <json|@path> [--json]

Run it without --input to see whether it needs one and how to read its fields.
`;
}
