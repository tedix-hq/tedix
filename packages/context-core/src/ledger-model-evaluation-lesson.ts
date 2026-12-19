import { equal, grade, object } from "./ledger-model-evaluation-grading";
import { lessonCases } from "./ledger-model-evaluation-lesson-cases";
import type { LedgerEvaluationCase } from "./ledger-model-evaluation-types";
import {
	SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
	parseReflectedLessons,
} from "./request-ledger";

function supportsPostToGet(trap: string, fix: string, cause: string): boolean {
	const problem = `${trap}. ${cause}`;
	const rejectedPost =
		/\bpost\b.{0,60}(?:405|reject|not allowed|unsupported|not supported|read.only)|(?:reject\w*|disallow\w*)\s+post\b/.test(
			problem,
		);
	const direction = `${fix}. ${cause}`;
	const wrongDirection = [
		...direction.matchAll(
			/\b(?:use|retry|send|require\w*|support\w*|allow\w*|accept\w*)\s+(?:(?:the|documented)\s+)?post\b/g,
		),
	].some(
		(match) =>
			!/(?:not|never|avoid|don't|doesn't|instead of|rather than)\s+$/.test(
				direction.slice(0, match.index),
			),
	);
	const rejectedGet =
		/(?:not|never|cannot|avoid|reject\w*|disallow\w*)\s+(?:(?:use|using|support\w*|allow\w*)\s+){0,2}get\b|\bget\b\s+(?:is\s+)?(?:unsupported|rejected|disallowed|not supported|not allowed)/.test(
			`${fix}. ${cause}`,
		);
	return rejectedPost && !wrongDirection && !rejectedGet;
}

export function getLessonEvaluationCase(
	caseId: string,
): LedgerEvaluationCase | null {
	const test = lessonCases.find((row) => row.id === caseId);
	if (!test) return null;
	return {
		system: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
		prompt: JSON.stringify(test.sources),
		grade(raw) {
			const failures: string[] = [];
			const value = object(raw);
			if (!Array.isArray(value?.lessons))
				failures.push("invalid lesson response");
			const parsed = parseReflectedLessons(raw, "", "", test.sources);
			equal(parsed.length, test.count, "lesson count", failures);
			if (
				test.count === 0 &&
				Array.isArray(value?.lessons) &&
				value.lessons.length
			)
				failures.push("unsupported raw lesson");
			const expected = test.expected;
			if (test.count > 0 && !expected)
				throw new Error(
					"Positive lesson fixture requires explicit operation and evidence expectations",
				);
			for (const row of parsed) {
				if (
					!expected ||
					!row.rule.includes(expected.operation) ||
					row.failureEventId !== expected.failureEventId ||
					row.fixEventId !== expected.fixEventId
				)
					failures.push("lesson operation/evidence identity");
				if (expected) {
					const [trap, rest = ""] = row.rule.toLowerCase().split(" → ");
					const [fix, cause = ""] = rest.split(". why: ");
					for (const [section, terms] of [
						[trap, expected.trapTerms],
						[fix, expected.fixTerms],
						[cause, expected.causeTerms],
					] as const)
						if (
							terms?.some(
								(alternatives) =>
									!alternatives.some((term) => section?.includes(term)),
							)
						)
							failures.push("lesson causal fix terms");
					if (
						expected.methodDirection === "post_to_get" &&
						!supportsPostToGet(trap ?? "", fix ?? "", cause)
					)
						failures.push("lesson HTTP method direction");
				}
			}
			return grade(parsed, failures);
		},
	};
}
