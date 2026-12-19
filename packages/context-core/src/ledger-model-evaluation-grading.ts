import type { LedgerEvaluationGrade } from "./ledger-model-evaluation-types";

export function grade(
	parsed: unknown,
	failures: string[],
): LedgerEvaluationGrade {
	return { passed: failures.length === 0, failures, parsed };
}

export function equal(
	actual: unknown,
	expected: unknown,
	label: string,
	failures: string[],
) {
	if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(label);
}

export function sorted<T>(rows: T[]): T[] {
	return rows.sort((a, b) =>
		JSON.stringify(a).localeCompare(JSON.stringify(b)),
	);
}

export function object(raw: string | null): Record<string, unknown> | null {
	try {
		const value = JSON.parse(raw ?? "");
		return value && typeof value === "object" && !Array.isArray(value)
			? value
			: null;
	} catch {
		return null;
	}
}
