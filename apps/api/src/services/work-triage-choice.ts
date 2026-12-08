import {
	type ClefAnswer,
	type ClefModelId,
	type ClefQuestion,
	runClef,
} from "../lib/clef";
import { organizationModelEnv } from "./unrouted-model-egress";
import type { DbClient } from "@tedix/db/client";

export async function clefWorkTriageChoice(
	context: { db: DbClient; env: CloudflareEnv },
	input: {
		orgId: string;
		model: ClefModelId;
		state: Record<string, unknown>;
		question: Extract<ClefQuestion, { type: "choice" }>;
		surface: string;
	},
): Promise<Extract<ClefAnswer, { type: "choice" }> | null> {
	const result = await runClef(
		organizationModelEnv(context.env, context.db, input.orgId),
		{
			modelId: input.model,
			state: input.state,
			questions: { disposition: input.question },
			surface: input.surface,
		},
	);
	const answer = result.ok ? result.answers.disposition : null;
	return answer?.type === "choice" ? answer : null;
}
