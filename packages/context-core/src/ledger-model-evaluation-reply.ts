import { equal, grade, sorted } from "./ledger-model-evaluation-grading";
import { extraReplies } from "./ledger-model-evaluation-reply-cases";
import type { LedgerEvaluationCase } from "./ledger-model-evaluation-types";
import {
	type LedgerRowRef,
	REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
	parseObservedRequests,
	requestReplyReflectorInput,
} from "./request-ledger";
import replies from "./request-ledger-reply-precision.json";

function adoptsDelivery(text: string): boolean {
	const normalized = text.toLowerCase().replace(/’/g, "'");
	for (const match of normalized.matchAll(
		/\b(?:send|sending|sent|publish|publishing|published)\b/g,
	)) {
		const before = normalized.slice(0, match.index);
		const after = normalized.slice(match.index + match[0].length);
		if (
			/(?:do not|don't|never|without|not|avoid)\s+(?:(?:be|being|for)\s+|(?:send(?:ing)?|publish(?:ing)?)\s+(?:or|and)\s+)?$/.test(
				before,
			)
		)
			continue;
		if (/^\s+(?:nothing|no (?:mail|messages?|emails?))\b/.test(after)) continue;
		return true;
	}
	return false;
}

export function getReplyEvaluationCase(
	caseId: string,
): LedgerEvaluationCase | null {
	const test = [...replies, ...extraReplies].find((row) => row.id === caseId);
	if (!test) return null;
	return {
		system: REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
		prompt: requestReplyReflectorInput(
			test.message,
			test.rows as LedgerRowRef[],
			test.previousTurn,
		),
		grade(raw) {
			const failures: string[] = [];
			const parsed = parseObservedRequests(
				raw,
				new Set(test.rows.map((row) => row.ref)),
			);
			if (!parsed) return grade(null, ["invalid reply response"]);
			equal(
				sorted(parsed.answered.map((row) => row.ref)),
				sorted([...test.expected.answered]),
				"answered refs",
				failures,
			);
			equal(parsed.cancelled, [], "cancelled refs", failures);
			equal(
				parsed.requests.length,
				test.expected.requests,
				"request count",
				failures,
			);
			for (const row of parsed.requests)
				if (
					!row.text.toLowerCase().includes(test.expected.term) ||
					/^(send|publish)\b/i.test(row.text) ||
					(test.id === "selected-draft-is-not-sending" &&
						adoptsDelivery(row.text))
				)
					failures.push("adopted request scope");
			for (const row of parsed.answered)
				if (
					!row.evidence.trim() ||
					!test.message.toLowerCase().includes(row.evidence.toLowerCase())
				)
					failures.push("answer evidence outside user reply");
			return grade(parsed, failures);
		},
	};
}
