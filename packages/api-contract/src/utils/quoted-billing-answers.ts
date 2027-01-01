/**
 * Task text in which someone wrote down what a billing read returned. A task
 * has one text for every reader: agents, members and the settlement check read
 * the same words, so the figures leave the stored text and the words stay.
 */
import type { JsonValue } from "../schemas/common";
import {
	namesBillingRead,
	withoutQuotedBillingText,
} from "./billing-result-text";
import { withoutReadsIn } from "./withheld-billing";
import { isStoredWorkResultText } from "./work-billing-notes";

const GOALS = new Set([
	"acceptanceContract",
	"acceptance_contract",
	"doneLooksLike",
	"successCriteria",
	"outcomeText",
]);

/**
 * Whether two texts are the same outcome. A run that began before its task was
 * cleaned up hands back the words it was given then.
 */
export const sameOutcome = (
	left: JsonValue | undefined,
	right: string | undefined,
) =>
	left === right ||
	(typeof left === "string" &&
		right !== undefined &&
		withoutQuotedAnswers(left, true) === withoutQuotedAnswers(right, true));

/**
 * The value without the figures of quoted billing answers, or itself when it
 * quotes none. A second pass changes nothing.
 */
export const withoutQuotedAnswers = <T extends JsonValue>(
	value: T,
	/** The value says what has to be reached, so limits in it are targets. */
	goal = false,
): T => {
	if (!goal && value && typeof value === "object" && !Array.isArray(value)) {
		const entries = Object.entries(value).map(
			([key, item]) =>
				[
					key,
					isStoredWorkResultText(key, item)
						? item
						: withoutQuotedAnswers(item as JsonValue, GOALS.has(key)),
				] as const,
		);
		const record: JsonValue = entries.some(
			([key, item]) => item !== (value as Record<string, JsonValue>)[key],
		)
			? Object.fromEntries(entries)
			: value;
		// Rich text splits one sentence over several nodes.
		return withoutReadsIn(
			record,
			(text) => text,
			namesBillingRead,
			isStoredWorkResultText,
		) as T;
	}
	return withoutReadsIn(
		value,
		(text) => withoutQuotedBillingText(text, goal),
		namesBillingRead,
		isStoredWorkResultText,
	) as T;
};
