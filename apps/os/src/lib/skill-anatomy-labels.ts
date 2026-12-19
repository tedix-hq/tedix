import type { SkillAnatomyStep } from "./skill-anatomy-step";

function words(identifier: string): string {
	return identifier
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_\-.]+/g, " ")
		.trim()
		.toLowerCase();
}

const sentenceCase = (text: string) =>
	text.length > 0 ? text[0]!.toUpperCase() + text.slice(1) : text;

/** "storefront.list_orders" → "list orders in storefront". */
function toolPhrase(call: string): string {
	const [namespace, method] = call.split(".");
	return `${words(method ?? call)} in ${words(namespace ?? "")}`;
}

/**
 * A step whose name is computed at run time is called by what it does, read
 * from the same source: the pause, the event it waits for, the tool it uses.
 * When the source says nothing readable, the row falls back to its position.
 */
export function purposeLabel(
	step: Pick<
		SkillAnatomyStep,
		| "kind"
		| "sleepDuration"
		| "eventType"
		| "toolCalls"
		| "usesModel"
		| "usesNetwork"
	>,
	index: number,
): string {
	if (step.kind === "sleep")
		return step.sleepDuration && /^[\w .-]+$/.test(step.sleepDuration)
			? `Pause for ${step.sleepDuration}`
			: "Pause";
	if (step.kind === "sleep_until") return "Pause until a set time";
	if (step.kind === "wait")
		return step.eventType
			? `Wait for ${words(step.eventType)}`
			: "Wait for an event";
	if (step.toolCalls.length > 0) {
		const more = step.toolCalls.length - 1;
		return `${sentenceCase(toolPhrase(step.toolCalls[0]!))}${
			more > 0 ? ` and ${more} more` : ""
		}`;
	}
	if (step.usesModel) return "Ask a model";
	if (step.usesNetwork) return "Make a network request";
	return `Step ${index + 1}`;
}

/** A readable label for an input's field name: "dryRun" → "Dry run". */
export function inputLabel(name: string): string {
	return sentenceCase(words(name)) || name;
}

/** What to enter, in plain words, for a declared input type. */
export function inputKindPhrase(type: string | null): string | null {
	switch (type) {
		case "string":
			return "Text";
		case "boolean":
			return "Yes or no";
		case "number":
		case "integer":
			return "A number";
		case "array":
			return "A list";
		case "object":
			return "A group of values";
		default:
			return null;
	}
}
