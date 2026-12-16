import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import {
	ModelCatalogConfigSchema,
	type ModelCatalogConfig,
} from "@tedix/api-contract/schemas/model-catalog-config";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { EvaluationAdmission } from "./evaluation-context";
import type { ModelGenerationSettings } from "@tedix/api-contract/schemas/model-generation";
import { resolveFacetGeneration } from "./facet-generation-settings";
/** Native Pi facet for structurally blind, tool-free verification. Parent retains admission and the ledger. */
import {
	defineExtension,
	LiveDoc,
	type AgentChange,
	type Extension,
	type HarnessSettings,
} from "@earendil-works/pi-durable";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import { PiAgent } from "./pi-agent";
import {
	assertToolFreeResultNotPruned,
	readToolFreeResult,
	saveToolFreeResult,
} from "./tool-free-result-cache";
import { sessionUserInput, entrySessionMessage } from "./pi-session-messages";
import { piEventFrames } from "./pi-event-projection";
import type { TedixSdkModel } from "./pi-model";
import {
	createToolFreePiModels,
	toolFreePiModel,
} from "./tool-free-pi-provider";
import type { PiApplicationProjection } from "./pi-types";

import { PiTurnAccounting } from "./pi-turn-accounting";
import { selectChatModelForTurn } from "./turn-model-selection";
import type { AigMetadata, AzureChatEnv } from "./llm";
import type { FacetTurnUsage } from "./step-telemetry";

export interface SynthesisFacetState {
	generation?: ModelGenerationSettings;
	evaluation?: EvaluationAdmission;
	modelCatalog?: ModelCatalogConfig;
	system: string | null;
	sessionKey?: string | null;
	modelRef: string | null;
	runId?: string | null;
	aigMetadata: AigMetadata | null;
	turnCount: number;
}
export interface SynthesisFacetTurnResult {
	assistantText: string;
	modelIdentity: TediSessionModelIdentity;
	requestId: string | null;
	turnCount: number;
	turnMs: number;
	usage?: FacetTurnUsage;
}
const FALLBACK_SYNTHESIS_SYSTEM =
	"You are completing one tool-free workflow synthesis turn. Use only the input in the message. Return the requested concise result without calling tools or assuming context that was not supplied.";
const TOOL_FREE_EXTENSION = defineExtension({
	name: "tedix.tool-free",
	tools: [],
});

export type SynthesisParentPort = Pick<
	import("./do").AgentTediDO,
	| "assertChatTurnActive"
	| "reservePiStep"
	| "recordPiStep"
	| "recordEvaluationContext"
	| "recordEvaluationModelReceipt"
>;

export class SynthesisSessionFacet extends PiAgent<
	Cloudflare.Env,
	SynthesisFacetState
> {
	protected override facetAdmissionClassName() {
		return "SynthesisSessionFacet";
	}
	initialState: SynthesisFacetState = {
		modelRef: null,
		system: null,
		aigMetadata: null,
		turnCount: 0,
	};
	private readonly accounting = new PiTurnAccounting(this.ctx.storage, {
		assertActive: async (runId) => {
			await (await this.parent()).assertChatTurnActive(runId);
		},
		reserveStep: async (input) => (await this.parent()).reservePiStep(input),
		recordStep: async (input) => (await this.parent()).recordPiStep(input),
	});
	protected async parent(): Promise<SynthesisParentPort> {
		const { AgentTediDO } = await import("./do");
		return this.parentAgent(AgentTediDO);
	}
	protected selected(): {
		model: TedixSdkModel;
		identity: ReturnType<typeof selectChatModelForTurn>["identity"];
	} {
		const selected = selectChatModelForTurn(
			this.env as unknown as AzureChatEnv,
			this.state.modelRef ? { modelRef: this.state.modelRef } : null,
			this.state.aigMetadata ?? undefined,
			undefined,
			undefined,
			this.facetBeforeDispatch(),
			undefined,
			undefined,
			this.state.modelCatalog,
		);
		if (typeof selected.model === "string")
			throw new Error("Native Pi requires a resolved governed model adapter");
		return { ...selected, model: selected.model };
	}
	protected override projection(): PiApplicationProjection {
		const models = createToolFreePiModels({
			maxSteps: () => (this.state.evaluation ? 1 : 10),
			afterDispatch: async (outcome) => {
				if (this.state.evaluation)
					await (await this.parent()).recordEvaluationModelReceipt(outcome);
			},
			callOptions: () =>
				this.state.evaluation
					? resolveFacetGeneration(
							this.selected().identity,
							this.state.generation,
							{},
							this.state.modelCatalog?.entries,
						).turnConfig
					: {},
			beforeDispatch: async (call, providerAttempt) => {
				if (!this.state.evaluation) return;
				if (this.state.turnCount !== 0)
					throw new Error("Evaluation cannot reuse previous Pi history");
				await (
					await this.parent()
				).recordEvaluationContext({
					runId: this.state.runId!,
					sessionKey: this.state.sessionKey!,
					admission: this.state.evaluation,
					providerAttempt,
					prompt: call.prompt,
					tools: call.tools,
					toolChoice: call.toolChoice,
					generation: {
						maxOutputTokens: call.maxOutputTokens,
						temperature: call.temperature,
						providerOptions: call.providerOptions,
					},
					model: this.selected().identity,
				});
			},
			runId: () => this.state.runId,
			selected: () => this.selected(),
			accounting: this.accounting,
			assertDispatch: () => this.assertFacetRuntimeDispatch(),
			receiptOperation: () => this.facetReceiptOperation(),
			assertOriginalReceipt: (runId, operationId) =>
				this.assertFacetOriginalReceipt(runId, operationId),
		});
		return {
			input: async (value) => sessionUserInput(value),
			message: entrySessionMessage,
			event: piEventFrames,
			models: () => models,
		};
	}

	protected override piExtension(): Extension {
		return TOOL_FREE_EXTENSION;
	}
	protected override piConfiguration(): AgentChange {
		return {
			model: {
				provider: "tedix",
				modelId: toolFreePiModel(this.selected().identity).id,
			},
			tools: [],
			extensions: [TOOL_FREE_EXTENSION],
			instructions: this.state.system ?? FALLBACK_SYNTHESIS_SYSTEM,
		};
	}
	protected override piSettings(): HarnessSettings {
		return { compaction: { enabled: false }, stream: { maxRetries: 0 } };
	}
	async configureSynthesisTurn(input: {
		generation?: ModelGenerationSettings;
		evaluation?: EvaluationAdmission;
		runId: string;
		sessionKey?: string;
		system: string;
		modelRef: string | null;
		aigMetadata: AigMetadata;
	}): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const modelCatalog =
					this.state.runId === input.runId && this.state.modelCatalog
						? ModelCatalogConfigSchema.parse(this.state.modelCatalog)
						: await getModelCatalogConfig(
								coreDb(this.env),
								input.aigMetadata.orgId ?? null,
							);
				const selected = await this.prepareFacetRuntimeAdmission({
					runId: input.runId,
					sessionKey: input.sessionKey ?? "",
					configuration: input,
				});
				if (selected) {
					this.setState({ ...this.state, ...input, modelCatalog });
					return;
				}
				const pending = await (
					await this.piHarness.pi()
				).inspect(BACKGROUND_CONTEXT);
				if (
					pending.tasks.length ||
					pending.submissions.length ||
					(await (await this.nativePiSession()).busy())
				)
					throw new Error("Synthesis turn configuration denied while busy");
				this.setState({ ...this.state, ...input, modelCatalog });
				await this.configurePiTurn();
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async runSynthesisTurn(input: {
		text: string;
	}): Promise<SynthesisFacetTurnResult> {
		return withCoreStore(
			this.env,
			async () => {
				const runId = this.state.runId;
				if (!runId) throw new Error("synthesis turn has no admitted run");
				const operationId = `tedix:synthesis:${runId}`;
				const admitted = await this.acceptFacetRuntimeTurn({
					runId,
					sessionKey: this.state.sessionKey ?? "",
					configuration: {
						modelRef: this.state.modelRef,
						runId: this.state.runId,
						sessionKey: this.state.sessionKey,
						system: this.state.system,
						aigMetadata: this.state.aigMetadata,
					},
					input: { text: input.text, operationId },
					operationId,
				});

				const complete = async (result: SynthesisFacetTurnResult) =>
					this.completeFacetRuntimeTurn(runId, operationId, {
						result,
						parentRunId: runId,
						accounting: await this.accounting.inspect(runId),
					});
				const completed =
					this.admissionAdapter?.completedFacetResult<SynthesisFacetTurnResult>(
						operationId,
					);
				const cached =
					completed ??
					readToolFreeResult<SynthesisFacetTurnResult>(
						this.ctx.storage,
						operationId,
						input.text,
					);
				if (cached) {
					if (this.state.turnCount < cached.turnCount)
						this.setState({
							...this.state,
							turnCount: cached.turnCount,
						});
					if (admitted && !completed) await complete(cached);
					return cached;
				}
				const readSubmission = async () => {
					const conversation = await this.nativeConversation();
					return (await this.piHarness.storage()).submissionByRequest(
						conversation.id,
						operationId,
						BACKGROUND_CONTEXT,
					);
				};
				if (admitted) {
					await this.configurePiTurn();
				} else {
					await assertToolFreeResultNotPruned(this.ctx.storage, async () => {
						const submission = await readSubmission();
						return submission?.type === "input" && submission.status === "done"
							? submission.answer
							: undefined;
					});
				}
				const startedAt = Date.now();
				await this.accounting.begin(runId);
				const terminal = await (
					await this.nativePiSession()
				).prompt(input.text, { operationId });
				if (terminal.status !== "done") {
					const conversation = await this.nativeConversation();
					const live = await (
						await this.piHarness.pi()
					).snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
					throw new Error(
						live?.runFailure?.detail ??
							terminal.reason ??
							"synthesis Pi turn failed",
					);
				}
				await this.accounting.assertComplete();
				const record = await readSubmission();
				if (
					!record ||
					record.status !== "done" ||
					record.type !== "input" ||
					record.answer === undefined
				)
					throw new Error("Native synthesis receipt has no exact answer");
				const entry = await this.entryById(record.answer);
				const answer = entry?.model?.find(
					(message) => message.role === "assistant",
				);
				if (!answer || answer.role !== "assistant")
					throw new Error("Native synthesis answer is not an assistant");
				const selected = this.selected();
				if (
					answer.provider !== "tedix" ||
					answer.model !==
						`${selected.identity.provider}/${selected.identity.model}`
				)
					throw new Error("synthesis answer model violates admitted model pin");
				const modelIdentity = selected.identity;
				const assistantText = answer.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.join("")
					.trim();
				const measuredUsage = await this.accounting.usage();
				const turnCount = this.state.turnCount + 1;
				const result = {
					...(measuredUsage.totalTokens !== null
						? { usage: measuredUsage }
						: {}),
					assistantText,
					modelIdentity,
					requestId: answer.responseId ?? null,
					turnCount,
					turnMs: Date.now() - startedAt,
				};
				saveToolFreeResult(
					this.ctx.storage,
					operationId,
					input.text,
					result,
					record.answer,
				);
				this.setState({ ...this.state, turnCount });
				await complete(result);
				return result;
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
}
