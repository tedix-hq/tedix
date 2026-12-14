import { AeoProbeOutputSchema } from "@tedix/api-contract/schemas/aeo";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import type { KernelEnv } from "../rpc/routers/kernel/llm";
import { generateAdmittedObject } from "./structured-inference";

export async function probeAeoQuery(
	env: KernelEnv,
	input: {
		organizationId: string;
		userId?: string;
		runId: string;
		query: string;
		modelId?: string;
	},
) {
	const modelRef =
		input.modelId &&
		(parseModelRef(input.modelId)
			? input.modelId
			: `workers-ai/${input.modelId}`);
	const result = await generateAdmittedObject(
		env,
		{
			organizationId: input.organizationId,
			userId: input.userId,
			runId: input.runId,
			source: "aeo_intent",
		},
		{
			schema: AeoProbeOutputSchema,
			functionId: "aeo.intent",
			system:
				"Answer the search query naturally and concisely in responseText. Then label the query's primary search intent: learning (informational), finding a specific site (navigational), comparing options (commercial), taking an action or purchasing (transactional), or unknown. Return only the requested fields.",
			prompt: input.query,
			maxOutputTokens: 1024,
			modelRef,
		},
	);
	return result && { ...result.object, modelRef: result.modelRef };
}
