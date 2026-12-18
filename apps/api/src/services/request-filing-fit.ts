import type { DbClient } from "@tedix/db/client";
import { REQUEST_FILING_POLICY } from "@tedix/api-contract/schemas/request-filing-policy";
import type { LedgerModel } from "./agent-session-request-ledger";
import { executeJevJudgment } from "./jev-judgment";
import {
	RequestFilingRefusal,
	RequestFilingUnavailable,
} from "./request-auto-filing";

// Jev emits a probability for every option. Short answer keys let it score the
// full menu without generating a UUID for each probability.
function filingOptions(ids: string[]) {
	return {
		...Object.fromEntries(ids.map((id, index) => [`c${index + 1}`, id])),
		NONE: "NONE",
		UNCLEAR: "UNCLEAR",
	} as Record<string, string>;
}

export function requestFilingFitModel(
	db: DbClient,
	env: CloudflareEnv,
	organizationId: string,
): NonNullable<LedgerModel["chooseProject"]> {
	return async ({ context, projectIds, workItemIds }) => {
		const policy = REQUEST_FILING_POLICY.choice;
		if (projectIds.length > 253)
			throw new RequestFilingRefusal(
				"Request filing portfolio exceeds choice options",
			);
		if (workItemIds.length > 253)
			throw new RequestFilingRefusal(
				"Request filing work items exceed choice options",
			);
		const projectOptions = filingOptions(projectIds);
		const workOptions = filingOptions(workItemIds);
		let unavailableReason: string | undefined;
		const result = await executeJevJudgment({
			db,
			env,
			context: { organizationId },
			state: { input: context },
			questions: {
				project: {
					type: "choice",
					instructions: policy.instructions,
					criteria: projectOptions,
				},
				work: {
					type: "choice",
					instructions: policy.workInstructions,
					criteria: workOptions,
				},
				actionable: { type: "noul", instructions: policy.actionInstructions },
			},
			model: policy.model,
			transport: "cloudflare",
			timeoutMs: policy.timeoutMs,
			source: "system:request-filing-fit",
			billingSource: "system",
			sessionType: "kernel",
			onUnavailable: (reason) => {
				unavailableReason = reason;
			},
		});
		if (!result)
			throw new RequestFilingUnavailable(
				"Request filing choice unavailable",
				unavailableReason,
			);
		const project = result.answers.project;
		const work = result.answers.work;
		const actionable = result.answers.actionable;
		const validChoice = (
			answer: typeof project | undefined,
			options: string[],
		): answer is NonNullable<typeof project> =>
			answer?.type === "choice" &&
			options.includes(answer.choice) &&
			options.every(
				(id) =>
					Number.isFinite(answer.probabilities[id]) &&
					answer.probabilities[id]! >= 0 &&
					answer.probabilities[id]! <= 1,
			) &&
			Number.isFinite(answer.confidence) &&
			answer.confidence >= 0 &&
			answer.confidence <= 1;
		if (
			!validChoice(project, Object.keys(projectOptions)) ||
			!validChoice(work, Object.keys(workOptions)) ||
			actionable?.type !== "noul" ||
			!Number.isFinite(actionable.noul) ||
			actionable.noul < 0 ||
			actionable.noul > 1
		)
			throw new RequestFilingRefusal("Request filing model answer was invalid");
		const tied = Object.keys(projectOptions).some(
			(id) =>
				id !== project.choice &&
				project.probabilities[id]! >= project.probabilities[project.choice]!,
		);
		return {
			projectId: tied ? "UNCLEAR" : projectOptions[project.choice]!,
			confidence: project.probabilities[project.choice]!,
			workItemId:
				work.choice !== "NONE" &&
				work.choice !== "UNCLEAR" &&
				work.probabilities[work.choice]! >=
					REQUEST_FILING_POLICY.autoApplyConfidence
					? workOptions[work.choice]!
					: null,
			actionable: actionable.noul >= 0.5,
		};
	};
}
