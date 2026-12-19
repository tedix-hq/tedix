export type LedgerEvaluationSurface = "status" | "intake" | "reply" | "lesson";
// For status, "production" is the frozen Astra qualification baseline.
// Promotion never rewrites the prompt identities of retained evaluation receipts.
export type LedgerEvaluationPromptVariant = "production" | "shorter_status";
export const LEDGER_QUALIFICATION_GRADING_VERSION = 4;

export interface LedgerEvaluationGrade {
	passed: boolean;
	failures: string[];
	parsed: unknown;
}

export interface LedgerEvaluationCase {
	system: string;
	prompt: string;
	grade(raw: string | null): LedgerEvaluationGrade;
}
