import { billingEvidence, hasOwner } from "./billing-evidence";
import { BILLING_FIGURES_PATH } from "./billing-figure-tools";
import { withoutQuotedAnswers } from "./quoted-billing-answers";

const WITHHELD = `[see ${BILLING_FIGURES_PATH}]`;
const MONEY = String.raw`([$€£])(\d+(?:\.\d{1,2})?)(?!\w|[.,]\d)`;
const LABEL_GAP = String.raw`[ \t:*_–—-]+`;
const BUDGET = new RegExp(
	String.raw`\bbudget\b${LABEL_GAP}${MONEY}|${MONEY}[*_]*[ \t]+[*_]*budget\b`,
	"gi",
);
const REQUEST_BUDGET = new RegExp(
	String.raw`\bbudget\b${LABEL_GAP}(?:of[ \t]+)?${MONEY}|${MONEY}[*_]*(?:[ \t]+[a-z-]+){0,3}[ \t]+[*_]*budget\b`,
	"gi",
);
const TOTAL = new RegExp(String.raw`\btotal\b${LABEL_GAP}${MONEY}`, "gi");
const REMAINING = new RegExp(
	String.raw`\bremaining\b${LABEL_GAP}${MONEY}`,
	"gi",
);

function cents(amount: string): number {
	const [whole, fraction = ""] = amount.split(".");
	return Number(whole + fraction.padEnd(2, "0"));
}

/**
 * The only redactions a result can undo: a budget supplied in the task and
 * its difference from the total already visible in the result.
 */
export function verifiedWorkBudgetRedactions(
	summary: string,
	task: string,
): string[] {
	if (
		hasOwner(summary) ||
		billingEvidence(summary, "amount") ||
		withoutQuotedAnswers(summary) !== summary
	)
		return [];
	const [budget, extraBudget] = summary.matchAll(BUDGET);
	const [total, extraTotal] = summary.matchAll(TOTAL);
	const [remaining, extraRemaining] = summary.matchAll(REMAINING);
	if (
		!budget ||
		!total ||
		!remaining ||
		extraBudget ||
		extraTotal ||
		extraRemaining
	)
		return [];
	const currency = (budget[1] ?? budget[3])!;
	const amount = (budget[2] ?? budget[4])!;
	if (total[1] !== currency || remaining[1] !== currency) return [];
	const limit = cents(amount);
	const spent = cents(total[2]!);
	const left = cents(remaining[2]!);
	if (
		![limit, spent, left].every(Number.isSafeInteger) ||
		limit - spent !== left
	)
		return [];
	const supplied = withoutQuotedAnswers(task);
	if (
		![...supplied.matchAll(REQUEST_BUDGET)].some(
			(match) =>
				(match[1] ?? match[3]) === currency &&
				cents((match[2] ?? match[4])!) === limit,
		)
	)
		return [];

	const hide = (match: RegExpMatchArray) =>
		match[0].replace(new RegExp(MONEY), WITHHELD);
	const withRemainderHidden = summary.replace(remaining[0], () =>
		hide(remaining),
	);
	return [
		withRemainderHidden,
		withRemainderHidden.replace(budget[0], () => hide(budget)),
	];
}
