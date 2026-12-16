import { withCoreStore } from "@tedix/db/core-store/scope";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import {
	ModelCatalogConfigSchema,
	type ModelCatalogConfig,
} from "@tedix/api-contract/schemas/model-catalog-config";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
/** Native Pi facet for structurally blind, tool-free verification. Parent retains admission and the ledger. */
import {
	defineExtension,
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
import { selectJudgeModelForTurn } from "./turn-model-selection";
import type { AigMetadata, AzureChatEnv } from "./llm";

export interface JudgeFacetState {
	modelCatalog?: ModelCatalogConfig;
	system: string | null;
	sessionKey?: string | null;
	runId?: string | null;
	aigMetadata: AigMetadata | null;
	turnCount: number;
}
export interface JudgeFacetTurnResult {
	assistantText: string;
	modelIdentity: TediSessionModelIdentity;
	requestId: string | null;
	turnCount: number;
	turnMs: number;
}
const FALLBACK_JUDGE_SYSTEM =
	"You are a blind verification judge. Assess ONLY the claim and evidence provided in the message. Cite exact supporting or refuting spans. Do not assume facts not present in the message.";
const TOOL_FREE_EXTENSION = defineExtension({
	name: "tedix.tool-free",
	tools: [],
});

export type JudgeParentPort = Pick<
	import("./do").AgentTediDO,
	"assertChatTurnActive" | "reservePiStep" | "recordPiStep"
>;

export class JudgeSessionFacet extends PiAgent<
	Cloudflare.Env,
	JudgeFacetState
> {
	protected override facetAdmissionClassName() {
		return "JudgeSessionFacet";
	}
	initialState: JudgeFacetState = {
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
	protected async parent(): Promise<JudgeParentPort> {
		const { AgentTediDO } = await import("./do");
		return this.parentAgent(AgentTediDO);
	}
	protected selected(): {
		model: TedixSdkModel;
		identity: TediSessionModelIdentity;
	} {
		const selected = selectJudgeModelForTurn(
			this.env as unknown as AzureChatEnv,
			this.state.aigMetadata ?? undefined,
			this.facetBeforeDispatch(),
			this.state.modelCatalog,
		);
		if (typeof selected.model === "string")
			throw new Error("Native Pi requires a resolved governed model adapter");
		return { ...selected, model: selected.model };
	}
	protected override projection(): PiApplicationProjection {
		const models = createToolFreePiModels({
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
			instructions: this.state.system ?? FALLBACK_JUDGE_SYSTEM,
		};
	}
	protected override piSettings(): HarnessSettings {
		return { compaction: { enabled: false }, stream: { maxRetries: 0 } };
	}
	async configureJudgeTurn(input: {
		runId: string;
		sessionKey?: string;
		system: string;
		aigMetadata: AigMetadata;
	}): Promise<{ priorTurnCount: number }> {
		return withCoreStore(
			this.env,
			async () => {
				const modelCatalog =
					this.state.runId === input.runId && this.state.modelCatalog
						? ModelCatalogConfigSchema.parse(this.state.modelCatalog)
						: await import("@tedix/db/core-store/scope").then(
								({ withCoreStore, coreDb }) =>
									withCoreStore(this.env, () =>
										getModelCatalogConfig(
											coreDb(this.env),
											input.aigMetadata.orgId ?? null,
										),
									),
							);
				const selected = await this.prepareFacetRuntimeAdmission({
					runId: input.runId,
					sessionKey: input.sessionKey ?? "",
					configuration: input,
				});
				if (selected) {
					this.setState({ ...this.state, ...input, modelCatalog });
					return { priorTurnCount: this.state.turnCount };
				}
				const pending = await (
					await this.piHarness.pi()
				).inspect(BACKGROUND_CONTEXT);
				if (
					pending.tasks.length ||
					pending.submissions.length ||
					(await (await this.nativePiSession()).busy())
				)
					throw new Error("Judge turn configuration denied while busy");
				const priorTurnCount = this.state.turnCount;
				this.setState({ ...this.state, ...input, modelCatalog });
				await this.configurePiTurn();
				return { priorTurnCount };
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async runJudgeTurn(input: { text: string }): Promise<JudgeFacetTurnResult> {
		return withCoreStore(
			this.env,
			async () => {
				const runId = this.state.runId;
				if (!runId) throw new Error("judge turn has no admitted run");
				const operationId = `tedix:judge:${runId}`;
				const admitted = await this.acceptFacetRuntimeTurn({
					runId,
					sessionKey: this.state.sessionKey ?? "",
					configuration: {
						runId: this.state.runId,
						sessionKey: this.state.sessionKey,
						system: this.state.system,
						aigMetadata: this.state.aigMetadata,
					},
					input: { text: input.text, operationId },
					operationId,
				});

				const complete = async (result: JudgeFacetTurnResult) =>
					this.completeFacetRuntimeTurn(runId, operationId, {
						result,
						parentRunId: runId,
						accounting: await this.accounting.inspect(runId),
					});
				const completed =
					this.admissionAdapter?.completedFacetResult<JudgeFacetTurnResult>(
						operationId,
					);
				const cached =
					completed ??
					readToolFreeResult<JudgeFacetTurnResult>(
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
				if (terminal.status !== "done")
					throw new Error(terminal.reason ?? "judge Pi turn failed");
				await this.accounting.assertComplete();
				const record = await readSubmission();
				if (
					!record ||
					record.status !== "done" ||
					record.type !== "input" ||
					record.answer === undefined
				)
					throw new Error("Native judge receipt has no exact answer");
				const entry = await this.entryById(record.answer);
				const answer = entry?.model?.find(
					(message) => message.role === "assistant",
				);
				if (!answer || answer.role !== "assistant")
					throw new Error("Native judge answer is not an assistant");
				const selected = this.selected();
				if (
					answer.provider !== "tedix" ||
					answer.model !==
						`${selected.identity.provider}/${selected.identity.model}`
				)
					throw new Error("judge answer model violates admitted model pin");
				const modelIdentity = selected.identity;
				const assistantText = answer.content
					.map((part) => (part.type === "text" ? part.text : ""))
					.join("")
					.trim();
				const turnCount = this.state.turnCount + 1;
				const result = {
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
