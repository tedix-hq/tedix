import {
	equal,
	grade,
	object,
	sorted,
} from "./ledger-model-evaluation-grading";
import { intakeTerms } from "./ledger-model-evaluation-precision-expectations";
import type { LedgerEvaluationCase } from "./ledger-model-evaluation-types";
import {
	type LedgerRowRef,
	REQUEST_INTAKE_SYSTEM_PROMPT,
	hasLedgerIntake,
	parseReflectedNewRows,
	requestIntakeInput,
} from "./request-ledger";
import cases from "./request-ledger-precision.json";

export function getIntakeEvaluationCase(
	caseId: string,
): LedgerEvaluationCase | null {
	const test = cases.find((row) => row.id === caseId);
	if (!test) return null;
	const rows = test.rows as LedgerRowRef[];
	const resolved = test.resolved as LedgerRowRef[];
	return {
		system: REQUEST_INTAKE_SYSTEM_PROMPT,
		prompt: requestIntakeInput(test.turn, [...rows, ...resolved], test.message),
		grade(raw) {
			const failures: string[] = [];
			const parsed = parseReflectedNewRows(raw, test.turn);
			if (!hasLedgerIntake(raw)) failures.push("invalid intake response");
			const value = object(raw);
			if (Array.isArray(value?.new) && value.new.length !== parsed.length)
				failures.push("discarded intake rows");
			equal(
				sorted(parsed.map((row) => row.kind)),
				sorted([...test.expected.new]),
				"intake kinds",
				failures,
			);
			for (const term of intakeTerms[test.id] ?? [])
				if (
					!parsed.some((row) =>
						/^\d+$/.test(term)
							? new RegExp(`\\b${term}\\b`).test(row.text)
							: row.text.toLowerCase().includes(term),
					)
				)
					failures.push(`missing scope: ${term}`);
			return grade(parsed, failures);
		},
	};
}
