import { ModelCatalogConfigSchema } from "@tedix/api-contract/schemas/model-catalog-config";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import type { ConversationFacet } from "./conversation-facet";
import {
	conversationStableSystemPrefix,
	type ConversationTurnConfiguration,
} from "./conversation-facet-configuration";
import { DelegationBudgetGate } from "./delegation-budget";
import { configureFacetGeneration } from "./facet-generation-settings";
import { promptCacheKey } from "./prompt-cache";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";

export async function configureConversationTurn(
	this: ConversationFacet,
	input: ConversationTurnConfiguration,
): Promise<number> {
	const executionRestriction = resolveTurnExecutionRestriction(
		input.executionRestriction ?? undefined,
		input,
	);
	if (executionRestriction && input.toolDescriptors.length)
		throw new Error("Restricted turn cannot register tools");
	if (
		this.state.runId === input.runId &&
		JSON.stringify(this.state.executionRestriction ?? null) !==
			JSON.stringify(executionRestriction ?? null)
	)
		throw new Error("Original conversation execution restriction changed");
	const modelCatalog =
		this.state.runId === input.runId && this.state.modelCatalog
			? ModelCatalogConfigSchema.parse(this.state.modelCatalog)
			: await import("@tedix/db/core-store/scope").then(
					({ withCoreStore, coreDb }) =>
						withCoreStore(this["env"], () =>
							getModelCatalogConfig(
								coreDb(this["env"]),
								input.aigMetadata.orgId ?? null,
							),
						),
				);
	const prior = this.state.turnCount;
	const gate = new DelegationBudgetGate(this["ctx"].storage);
	await gate.enroll(input.runId, input.delegationBudget);
	const retainedBudget = await gate.inspect(input.runId);
	if (retainedBudget)
		input = {
			...input,
			delegationBudget: {
				maxToolCalls: retainedBudget.maxToolCalls,
				maxTokens: retainedBudget.maxTokens,
				maxUsd: retainedBudget.maxUsd,
				deadlineAt: retainedBudget.deadlineAt,
				...(retainedBudget.closing ? { closing: retainedBudget.closing } : {}),
			},
		};
	if (
		this.state.runId === input.runId &&
		JSON.stringify(this.state.turnMetadata ?? null) !==
			JSON.stringify(input.turnMetadata ?? null)
	)
		throw new Error(
			"Authenticated Pi turn metadata changed for an existing run",
		);
	await this["accounting"].enrollDispatch(input.runId, async () => {
		await (await this["parent"]()).enrollFacetDispatchRun(input.runId);
	});
	const stableSystemPrefix = conversationStableSystemPrefix(input);
	const cacheIdentity =
		stableSystemPrefix &&
		input.promptCacheSurface &&
		input.aigMetadata.orgId &&
		input.aigMetadata.tediId
			? {
					orgId: input.aigMetadata.orgId,
					tediId: input.aigMetadata.tediId,
					surface: input.promptCacheSurface,
					stableSystemPrefix,
				}
			: null;
	this["setState"]({
		...this.state,
		...input,
		modelCatalog,
		stableSystemPrefix,
		promptCacheKey: cacheIdentity ? await promptCacheKey(cacheIdentity) : null,
		adaptiveRouting: input.adaptiveRouting ?? null,
		observerModelRef: input.observerModelRef ?? null,
		observerDeployment: input.observerDeployment ?? null,
		turnMetadata: input.turnMetadata ?? null,
		executionRestriction: executionRestriction ?? null,
		generation: configureFacetGeneration(this.state, input),
		toolRegistryUnavailableRunId: null,
		budgetStop: null,
		stopForApproval: input.stopForApproval === true,
		approvalNotice: null,
		finalReportStop: null,
		lastModelError: null,
		lastToolsOffAnswer: null,
		selectedTurnModels: [],
		imageRefs: [],
	});
	await this["accounting"].begin(input.runId);
	await this.configurePiTurn();
	return prior;
}
