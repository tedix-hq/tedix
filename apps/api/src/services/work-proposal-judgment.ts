import { AgentTurnTriageModelSchema } from "@tedix/api-contract/schemas/agent-turn-triage-models";
import { REQUEST_FILING_POLICY } from "@tedix/api-contract/schemas/request-filing-policy";
import type { DbClient } from "@tedix/db/client";
import {
	buildProposalQuestion,
	parseProposalJevAnswer,
} from "../jobs/work-proposal-classification-prompt";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { executeJevJudgment } from "./jev-judgment";
import {
	organizationModelEnv,
	requireUnrestrictedModelEgress,
} from "./unrouted-model-egress";
import { clefWorkTriageChoice } from "./work-triage-choice";

const SURFACE = "work-proposal-triage";

export function holdReason(choice: string): [string, string] {
	if (choice === "hold_overlap")
		return [
			"Current Work may already cover this proposal.",
			"Compare the scopes before accepting or merging.",
		];
	if (choice === "hold_authority")
		return [
			"The action may need explicit human authority or a higher risk rating.",
			"Confirm the risk and required authority before accepting.",
		];
	return [
		"The proposal's fit or value is unclear.",
		"Review the expected benefit and cost against current project priorities.",
	];
}

export async function judgeWorkProposal(
	context: { db: DbClient; env: CloudflareEnv },
	orgId: string,
	state: Record<string, unknown>,
	confidence: number,
) {
	const question = buildProposalQuestion();
	const model = AgentTurnTriageModelSchema.safeParse(
		REQUEST_FILING_POLICY.choice.model,
	);
	const clef = model.success
		? await clefWorkTriageChoice(context, {
				orgId,
				state,
				question,
				model: model.data,
				surface: SURFACE,
			})
		: null;
	const score = clef
		? Math.min(clef.confidence, clef.probabilities[clef.choice] ?? 0)
		: 0;
	if (clef && score >= confidence)
		return { choice: clef.choice, score, decider: "Clef" as const };

	try {
		await requireUnrestrictedModelEgress(context.db, orgId, SURFACE);
		const result = await executeJevJudgment({
			db: context.db,
			env: organizationModelEnv(context.env, context.db, orgId),
			context: { organizationId: orgId },
			state: JSON.stringify(state),
			questions: { disposition: question },
			timeoutMs: REQUEST_FILING_POLICY.choice.timeoutMs,
			transport: "cloudflare",
			source: `system:${SURFACE}`,
			billingSource: "system",
			sessionType: "kernel",
		});
		const verdict = parseProposalJevAnswer(result?.answers.disposition);
		if (verdict) return verdict;
	} catch (error) {
		// Missing egress, billing, or model availability leaves this with the owner.
		console.warn({
			event: "work_proposal_jev_failed",
			orgId,
			error: safeExceptionTopology(error),
		});
	}
	return clef ? { choice: clef.choice, score, decider: "Clef" as const } : null;
}
