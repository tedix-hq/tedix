import { scopeCases } from "./ledger-model-evaluation-cases";
import { getIntakeEvaluationCase } from "./ledger-model-evaluation-intake";
import { lessonCases } from "./ledger-model-evaluation-lesson-cases";
import { getLessonEvaluationCase } from "./ledger-model-evaluation-lesson";
import { extraReplies } from "./ledger-model-evaluation-reply-cases";
import { getReplyEvaluationCase } from "./ledger-model-evaluation-reply";
import { getStatusEvaluationCase } from "./ledger-model-evaluation-status";
import type {
	LedgerEvaluationCase,
	LedgerEvaluationPromptVariant,
	LedgerEvaluationSurface,
} from "./ledger-model-evaluation-types";
import cases from "./request-ledger-precision.json";
import replies from "./request-ledger-reply-precision.json";

export function listLedgerEvaluationCases(): Array<{
	surface: LedgerEvaluationSurface;
	caseId: string;
}> {
	return [
		...scopeCases.map((row) => ({
			surface: "status" as const,
			caseId: row.id,
		})),
		...cases.flatMap((row) => [
			{ surface: "status" as const, caseId: row.id },
			{ surface: "intake" as const, caseId: row.id },
		]),
		...[...replies, ...extraReplies].map((row) => ({
			surface: "reply" as const,
			caseId: row.id,
		})),
		...lessonCases.map((row) => ({
			surface: "lesson" as const,
			caseId: row.id,
		})),
	];
}

export async function hashLedgerEvaluationCase(
	value: Pick<LedgerEvaluationCase, "system" | "prompt">,
) {
	const hash = async (text: string) =>
		Array.from(
			new Uint8Array(
				await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
			),
		)
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
	return {
		systemHash: await hash(value.system),
		inputHash: await hash(value.prompt),
	};
}

export function getLedgerEvaluationCase(
	surface: LedgerEvaluationSurface,
	caseId: string,
	promptVariant: LedgerEvaluationPromptVariant = "production",
): LedgerEvaluationCase | null {
	if (
		!["production", "shorter_status"].includes(promptVariant) ||
		(promptVariant === "shorter_status" && surface !== "status")
	)
		return null;
	switch (surface) {
		case "status":
			return getStatusEvaluationCase(caseId, promptVariant);
		case "intake":
			return getIntakeEvaluationCase(caseId);
		case "reply":
			return getReplyEvaluationCase(caseId);
		case "lesson":
			return getLessonEvaluationCase(caseId);
		default:
			return null;
	}
}
