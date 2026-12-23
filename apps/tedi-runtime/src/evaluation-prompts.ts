import type { EvaluationRequest } from "@tedix/api-contract/schemas/evaluation-context";
import { AGENT_RUNTIME_PROMPT } from "./runtime-tool-guidance";

export interface EvaluationAdmission extends EvaluationRequest {
	workflowRunId: string;
	workItemId: string;
	workAttemptId: string;
	workExternalSessionKey?: string;
	skillId: string;
	skillRevision: number;
	workflowSourceSha256: string;
	executionEpoch: number;
	agents: string;
	agentsProof?: EvaluationAbsenceProof;
}

export interface EvaluationAbsenceProof {
	version: 2;
	tediId: string;
	path: "AGENTS.md";
	artifacts: {
		configured: true;
		repoFound: true;
		cloneOk: true;
		attempted: true;
		fileFound: false;
	};
}

export const EVALUATION_SYSTEM =
	"You are an independent evaluator. Evaluate only the explicitly supplied workflow rules and case evidence. Do not infer labels, earlier decisions or examples from outside this input. Return the requested evaluation directly. You have no tools or conversation history.";

export function evaluationSessionKey(runId: string): string {
	return `workflow:synth:evaluation:${runId}`;
}

export function evaluationSystem(admission: EvaluationAdmission): string {
	return `${EVALUATION_SYSTEM}${AGENT_RUNTIME_PROMPT}\n\n## Reviewed organization instructions (AGENTS.md)\n\n${admission.agents}`;
}

/** Pi's instructions section is tagged by its native prompt renderer. */
export function evaluationNativeSystem(admission: EvaluationAdmission): string {
	return `<instructions>\n${evaluationSystem(admission)}\n</instructions>`;
}
