import {
	defaultRunnerChecks,
	type RunnerChecks,
} from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { REVIEW_FINDING_LIMIT } from "@tedix/api-contract/utils/review-finding";
import type { WorkItem } from "../../schema/work-items";

export const reviewDue = (at: string, checks: RunnerChecks) =>
	new Date(Date.parse(at) + checks.deadlineHours * 3_600_000).toISOString();

export function reviewRoundCap(item: WorkItem) {
	const cap = item.metadata?.reviewMaxRounds;
	return typeof cap === "number" ? cap : defaultRunnerChecks.maxRounds;
}

/** A finding posted on the original Work. Its id is how later checks refer to it. */
export type ReviewFinding = {
	id: string;
	text: string;
	round: number;
	/** Existed before this Work: noted on it, not a reason to fail it. */
	preExisting?: boolean;
};

const findingKey = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const PRE_EXISTING_TAG =
	/^\s*(?:\[\s*)?pre-?existing\s*(?:\]\s*)?(?:[:\-–]\s*)?/i;

const FINDING_REF =
	/^\s*(?:\[\s*)?(F\d{1,3})(?:\s*\](?=[\s:\-–]|$)|(?=[\s:\-–]|$))\s*(?:[:\-–]\s*)?/i;

export function postedReviewFindings(
	item: Pick<WorkItem, "metadata">,
): ReviewFinding[] {
	const list = item.metadata?.reviewFindings;
	return Array.isArray(list)
		? list.flatMap((f) =>
				isRecord(f) &&
				typeof f.id === "string" &&
				typeof f.text === "string" &&
				typeof f.round === "number"
					? [
							{
								id: f.id,
								text: f.text,
								round: f.round,
								...(f.preExisting === true ? { preExisting: true } : {}),
							},
						]
					: [],
			)
		: [];
}

/**
 * Sort a check's findings against what is already posted on the original.
 * A finding that names a posted id (F2) or repeats its text points at that
 * finding and is never posted again. "[pre-existing]" findings are only noted.
 */
export function classifyReviewFindings(
	findings: readonly string[],
	posted: readonly ReviewFinding[],
	round: number,
	evidence?: string,
) {
	const fresh: ReviewFinding[] = [];
	const preExisting: ReviewFinding[] = [];
	const stillOpen: ReviewFinding[] = [];
	const seen = new Set<string>();
	let next = Math.max(0, ...posted.map((f) => Number(f.id.slice(1)) || 0)) + 1;
	for (const raw of findings) {
		let text = raw;
		let pre = false;
		let ref: string | undefined;
		for (let i = 0; i < 2; i++) {
			const tag = PRE_EXISTING_TAG.exec(text);
			if (tag) {
				pre = true;
				text = text.slice(tag[0].length);
			}
			const match = FINDING_REF.exec(text);
			if (match) {
				ref = match[1]!.toUpperCase();
				text = text.slice(match[0].length);
			}
		}
		text = text.trim();
		const prior =
			posted.find((f) => f.id === ref) ??
			(text
				? posted.find((f) => findingKey(f.text) === findingKey(text))
				: undefined);
		if (prior) {
			if (!prior.preExisting && !seen.has(prior.id)) stillOpen.push(prior);
			seen.add(prior.id);
			continue;
		}
		// A bare id that names nothing posted says nothing; the verdict's
		// evidence is what the check actually found.
		text ||= ref ? (evidence?.trim() ?? "") : raw.trim();
		const key = findingKey(text);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		const finding: ReviewFinding = {
			id: `F${next++}`,
			text: text.slice(0, REVIEW_FINDING_LIMIT),
			round,
			...(pre ? { preExisting: true } : {}),
		};
		(pre ? preExisting : fresh).push(finding);
	}
	return { fresh, preExisting, stillOpen };
}
