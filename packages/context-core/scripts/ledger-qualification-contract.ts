import type {
	LedgerEvaluationSurface,
	LedgerEvaluationPromptVariant,
} from "../src/ledger-model-evaluation-types";

export type ModelRef =
	| "azure-openai/gpt-6-astra"
	| "azure-openai/gpt-6.1-sol"
	| "azure-openai/gpt-6-luna"
	| "azure-openai/gpt-6.1-terra";
export interface Job {
	surface: LedgerEvaluationSurface;
	caseId: string;
	promptVariant: LedgerEvaluationPromptVariant;
	modelRef: ModelRef;
	repetition: number;
}
interface Input extends Omit<Job, "repetition"> {
	evaluationId: string;
}
export interface ManagedResult {
	systemHash: string;
	inputHash: string;
	status: string;
	output: string | null;
	[key: string]: unknown;
}

export const MODELS: ModelRef[] = [
	"azure-openai/gpt-6-astra",
	"azure-openai/gpt-6.1-sol",
	"azure-openai/gpt-6-luna",
	"azure-openai/gpt-6.1-terra",
];

export type EvaluationCaller = (input: Input) => Promise<ManagedResult>;

export function validateIdentity(
	response: ManagedResult,
	job: Job,
	evaluationId: string,
) {
	for (const key of ["surface", "caseId", "promptVariant", "modelRef"] as const)
		if (response[key] !== job[key])
			throw new Error("Managed evaluation identity mismatch");
	if (response.evaluationId !== evaluationId)
		throw new Error("Managed evaluation identity mismatch");
}
