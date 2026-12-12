import {
	conversationProjection,
	FALLBACK_SYSTEM,
	PI_MODEL,
} from "./conversation-facet-projection";
import {
	conversationApprovals,
	type ToolApproval,
} from "./conversation-facet-approvals";
import { conversationBudgets } from "./conversation-facet-budgets";
import { conversationPiExtension } from "./conversation-facet-pi-extension";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";
import type { TurnExecutionRestriction } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { getModelCatalogConfig } from "@tedix/db/queries/model-catalog";
import {
	ModelCatalogConfigSchema,
	type ModelCatalogConfig,
} from "@tedix/api-contract/schemas/model-catalog-config";
import { assistantMessageText } from "./facet-submission-result";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RunSteering } from "./run-steering";
import { steeringTextForRun } from "./turn-trust";
import {
	RuntimeRunSteeringInputSchema,
	type RuntimeRunSteeringInput,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { resolveModelInputBudgetTokens } from "./model-input-budget";
import type { ModelGenerationSettings } from "@tedix/api-contract/schemas/model-generation";
import {
	findCatalogEntry,
	type AdaptiveRoutingContext,
} from "@tedix/api-contract/schemas/model-catalog";
import type { TurnImagePart } from "@tedix/voice/stt";
import { type Message } from "@earendil-works/pi-ai";
import {
	type Extension,
	type AgentChange,
	type HookApi,
	LiveDoc,
} from "@earendil-works/pi-durable";
import type { SessionMessage } from "agents/sessions";
import { conversationCompactionSettings } from "./pi-compaction";
import { admitTediNativeRecovery, canceledChatRunMessage } from "./pi-recovery";
import { PiAgent } from "./pi-agent";
import {
	PiImageBridge,
	createPiEventProjection,
	piViewShowsSettlement,
} from "./pi-event-projection";
import type { PiApplicationProjection, PiContext } from "./pi-types";
import { type TedixSdkModel } from "./pi-model";

import { PiTurnAccounting } from "./pi-turn-accounting";
import { configureFacetGeneration } from "./facet-generation-settings";
import { type FacetToolDescriptor } from "./facet-tool-descriptors";
import {
	workflowImageUri,
	type WorkflowImageRef,
} from "./workflow-image-handoff";
import { selectChatModelForTurn } from "./turn-model-selection";
import { loadTediModelFallback } from "./model-fallback";
import {
	attributableConversationModel,
	type SelectedConversationModelIdentity,
} from "./turn-model-attribution";
import { FacetTurnGate } from "./facet-turn-gate";
import { TurnHeapProxy } from "./turn-heap-proxy";
import { type AigMetadata, type AzureChatEnv } from "./llm";
import { type FacetTurnUsage } from "./step-telemetry";
import {
	resolveFacetStepCeiling,
	stoppedTurnNotice,
	emptyTurnModelError,
	finalReportReason,
	composeStoppedTurnText,
	CONTINUATION_WITHOUT_ANSWER,
	finalReportPrompt,
	finalReportStopFor,
	selectedModelRef,
	type FinalReportStop,
} from "./facet-turn-stop";
import { promptCacheKey } from "./prompt-cache";
import { MODEL_TURN_FAILED_PREFIX } from "./runtime-error-settlement";
import {
	DelegationBudgetGate,
	isDelegatedToolCallBudgetStop,
	type DelegatedTurnBudget,
} from "./delegation-budget";

export interface ConversationFacetState {
	modelCatalog?: ModelCatalogConfig;
	delegationBudget?: DelegatedTurnBudget;
	/** Authenticated parent-stamped transport identity; never a model/tool authority grant. */
	turnMetadata?: Record<string, unknown> | null;
	/** Parent-stamped full system prompt (persona + addenda + MCP notes). */
	system: string | null;
	/** Stable parent-owned persona prefix eligible for provider prompt caching. */
	stableSystemPrefix?: string | null;
	/** Opaque tenant+tedi+surface+prefix cache namespace. */
	promptCacheKey?: string | null;
	/** Parent-stamped per-role model ref (modelPolicy.chatModelRef). */
	modelRef: string | null;
	observerModelRef?: string | null;
	observerDeployment?: string | null;
	/**
	 * Server-derived facts authorizing adaptive routing for this exact turn.
	 * Null is a denial and is deliberately persisted so a later ineligible turn
	 * cannot inherit a prior maintenance cycle's authority after hibernation.
	 */
	adaptiveRouting: AdaptiveRoutingContext | null;
	/** Parent-stamped AI Gateway attribution, persisted across facet eviction. */
	aigMetadata: AigMetadata | null;
	/** Session key this facet serves (facet name is its sanitized form). */
	sessionKey: string | null;
	/**
	 * Active turn's runId — the key into the parent's per-turn tool registry.
	 * Stamped per turn; a tool proxy call outside a live parent registry entry
	 * (e.g. after a parent eviction) interrupts until the parent rebuilds it.
	 */
	runId: string | null;
	/** Persisted stop fence: a restart must not erase a budget/step stop. */
	recoveryBlockedRunId?: string | null;
	/** Cleared only when the parent deliberately rebuilds the tool registry. */
	toolRegistryUnavailableRunId?: string | null;
	/** Parent loop-policy step ceiling for this turn (null → no step-count stop;
	 * the turn is bounded by wall clock and the daily budget only). */
	maxSteps: number | null;
	/** Optional surface-specific response ceiling (null → full facet allowance). */
	maxOutputTokens?: number | null;
	/** Optional surface-specific reasoning effort. */
	reasoning?: ModelGenerationSettings["reasoningEffort"] | null;
	generation?: ModelGenerationSettings;
	executionRestriction?: TurnExecutionRestriction | null;
	/** The turn's tool surface, persisted so getTools() survives eviction. */
	toolDescriptors: FacetToolDescriptor[];
	/** Completed turns on this facet (identity across hibernation). */
	turnCount: number;
	selectedTurnModels?: SelectedConversationModelIdentity[];
	finalReportStop?: FinalReportStop | null;
	budgetStop?: { kind: FacetBudgetStopReason; reason: string } | null;
	/** Provider error text of the last settled model step; null when it finished cleanly. */
	lastModelError?: string | null;
	/** Canonical successful tools-off answer; invalidated before the next round. */
	lastToolsOffAnswer?: { runId: string; textSha256: string } | null;
	imageRefs?: WorkflowImageRef[];
}

/** Why a facet turn's loop was stopped early by a per-turn ceiling. */
export type FacetBudgetStopReason = "step_ceiling" | "delegation_budget";

export interface ConversationFacetTurnResult {
	assistantText: string;
	/** Present only when all model rounds producing fresh text agree. */
	modelIdentity?: SelectedConversationModelIdentity;
	requestId: string | null;
	turnCount: number;
	/** Total wall-clock inside the facet for this turn. */
	turnMs: number;
	/** Present when the mid-turn budget gate stopped the loop early (the daily
	 * token budget was exhausted mid-turn, or the absolute per-turn
	 * provider-call ceiling fired). The turn still settles normally with a
	 * clear notice appended to the assistant text. */
	stopReason?: FacetBudgetStopReason;
	/**
	 * Aggregate model-reported token usage for the turn, summed across the
	 * facet's native Pi provider calls (persisted in the run accounting journal).
	 * Absent when any attempt lacks measured usage (null-absent) so the parent's ledger
	 * mirror falls back to its own step buffer rather than fabricating a zero.
	 */
	usage?: FacetTurnUsage;
}

export interface ConversationTurnConfiguration {
	executionRestriction?: TurnExecutionRestriction | null;
	delegationBudget?: DelegatedTurnBudget;
	turnMetadata?: Record<string, unknown> | null;
	system: string;
	stableSystemPrefix?: string | null;
	promptCacheSurface?: string | null;
	modelRef: string | null;
	observerModelRef?: string | null;
	observerDeployment?: string | null;
	adaptiveRouting?: AdaptiveRoutingContext | null;
	aigMetadata: AigMetadata;
	sessionKey: string;
	runId: string;
	maxSteps: number | null;
	maxOutputTokens?: number | null;
	reasoning?: ModelGenerationSettings["reasoningEffort"] | null;
	generation?: ModelGenerationSettings;
	toolDescriptors: FacetToolDescriptor[];
	/**
	 * Home delegated this turn for a signed-in person. Its message arrives as
	 * an instruction, and so does a follow-up they send while it runs.
	 */
	delegated?: boolean;
}

export interface ConfiguredConversationTurn {
	originalUiMessage?: SessionMessage;
	regenerationOf?: string;
	configuration: ConversationTurnConfiguration;
	text: string;
	firstTurnText?: string;
	images?: TurnImagePart[];
	imageRefs?: WorkflowImageRef[];
	freshHistory?: boolean;
	durableSubmissionId?: string;
}

interface PendingFacetSubmission {
	originalUiMessage?: SessionMessage;
	configuration: ConversationTurnConfiguration;
	submissionId: string;
	priorTurnCount: number;
	turnInput: {
		text: string;
		imageRefs?: WorkflowImageRef[];
		images?: TurnImagePart[];
	};
}
const EMPTY_STATE: ConversationFacetState = {
	system: null,
	modelRef: null,
	adaptiveRouting: null,
	aigMetadata: null,
	sessionKey: null,
	runId: null,
	maxSteps: null,
	toolDescriptors: [],
	turnCount: 0,
};

export type ConversationParentPort = Pick<
	import("./do").AgentTediDO,
	| "reconcileFacetToolEffect"
	| "assertChatTurnActive"
	| "reservePiStep"
	| "recordPiStep"
	| "recordModelFallback"
	| "enrollFacetDispatchRun"
	| "recordFacetModelStep"
	| "executeFacetTool"
	| "facetToolApprovalDecision"
>;

export class ConversationFacet extends PiAgent<
	Cloudflare.Env,
	ConversationFacetState
> {
	initialState = EMPTY_STATE;
	protected override facetAdmissionClassName(): string | null {
		return "ConversationFacet";
	}
	private readonly configuredTurnGate = new FacetTurnGate();
	private readonly runSteering = new RunSteering({
		load: async (runId) =>
			(await this.ctx.storage.get(`run-steering:${runId}`)) ?? [],
		save: (runId, receipts) =>
			this.ctx.storage.put(`run-steering:${runId}`, receipts),
		assertActive: async (runId) => {
			if (this.state.runId !== runId)
				throw new Error("Steering targets a different run");
			await this.assertFacetRuntimeDispatch();
			await (await this.parent()).assertChatTurnActive(runId);
			const pending = await this.ctx.storage.get<PendingFacetSubmission>(
				"pi-facet-pending-submission",
			);
			if (!pending || pending.configuration.runId !== runId)
				throw new Error("Run has no active submission");
			if (!(await this.runningTurnOperation(pending.submissionId)))
				throw new Error("Run is no longer running");
			return pending.submissionId;
		},
		submit: async (operationId, content, sentByPerson) => {
			const pending = await this.ctx.storage.get<PendingFacetSubmission>(
				"pi-facet-pending-submission",
			);
			const delegated =
				pending !== undefined &&
				operationId.startsWith(`${pending.submissionId}:steer:`) &&
				pending.configuration.delegated === true;
			await (
				await this.nativePiSession()
			).steer(steeringTextForRun({ delegated, sentByPerson, content }), {
				operationId,
				whenIdle: "reject",
			});
		},
		lookup: async (operationId) => {
			const conversation = await this.nativeConversation();
			const record = await (
				await this.piHarness.storage()
			).submissionByRequest(conversation.id, operationId, BACKGROUND_CONTEXT);
			if (!record) return undefined;
			const submission = await (
				await this.piHarness.pi()
			).submission(record.id, BACKGROUND_CONTEXT);
			return submission ? { record, submission } : undefined;
		},
	});
	private heapProxy = new TurnHeapProxy();
	private selected?: ReturnType<ConversationFacet["selectModelForTurn"]>;
	/**
	 * The model this run moved to after its selected one failed. Later model
	 * rounds of the run start there instead of paying for the failed model
	 * again; an unavailable model (retired, out of credits) fails every round.
	 */
	private runFallback?: { runId: string; from: string; to: string };
	private readonly accounting = new PiTurnAccounting(this.ctx.storage, {
		reconcileEffect: async (runId, toolCallId) =>
			(await this.parent()).reconcileFacetToolEffect(runId, toolCallId),
		assertActive: async (runId) =>
			(await this.parent()).assertChatTurnActive(runId),
		reserveStep: async (input) => {
			await new DelegationBudgetGate(this.ctx.storage).reserveInference(
				input.runId,
				input.stepId,
				input.estimatedTokens,
			);
			return (await this.parent()).reservePiStep(input);
		},
		recordStep: async (input) => {
			await new DelegationBudgetGate(this.ctx.storage).recordInferenceUsage(
				input.runId,
				input.stepId,
				input.actualTokens,
			);
			return (await this.parent()).recordPiStep(input);
		},
	});
	private readonly nativeInstanceId = crypto.randomUUID();
	private readonly admittedResumptions = new Set<number>();
	private async admitResumedNativeTask(
		api: HookApi,
		context: PiContext,
	): Promise<void> {
		const original = await api.memo<string>(
			"tedix-task-origin-instance",
			context,
		);
		if (original === undefined) {
			await api.memo<string>(
				"tedix-task-origin-instance",
				this.nativeInstanceId,
				context,
			);
			return;
		}
		if (
			original === this.nativeInstanceId ||
			this.admittedResumptions.has(api.taskId)
		)
			return;
		const runId = this.requireRunId();
		const createdAt = await this.ctx.storage.transaction(async (tx) => {
			const key = `pi-recovery-incident-created:v1:${runId}`;
			const known = await tx.get<number>(key);
			if (known !== undefined) return known;
			const value = Date.now();
			await tx.put(key, value);
			return value;
		});
		const conversation = await this.nativeConversation();
		const view = await conversation.context(context);
		const live = await (
			await this.piHarness.pi()
		).snapshot(LiveDoc, conversation.id, context);
		const progress = JSON.stringify({
			entries: view.entries
				.filter((entry) =>
					entry.model?.some((message) => message.role !== "system"),
				)
				.map((entry) => entry.id),
			partial: live?.generation?.message?.content ?? [],
			tools:
				live?.tools?.map((tool) => ({
					id: tool.callId,
					entry: tool.entry ?? null,
					output: tool.output ?? null,
				})) ?? [],
		});
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(progress),
		);
		const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
			byte.toString(16).padStart(2, "0"),
		).join("");
		const cold = await this.ctx.storage.transaction(async (tx) => {
			const key = `pi-cold-resume-budget:v1:${runId}:${api.taskId}`;
			const prior = await tx.get<{ progress: string; count: number }>(key);
			const count = prior?.progress === fingerprint ? prior.count + 1 : 1;
			if (count > 3) return false;
			await tx.put(key, { progress: fingerprint, count });
			return true;
		});
		if (!cold) {
			this.setState({ ...this.state, recoveryBlockedRunId: runId });
			throw new Error(
				"Native recovery stopped: fourth cold resume without real progress; partial state retained",
			);
		}
		const admission = await admitTediNativeRecovery(
			this.ctx.storage,
			runId,
			{ createdAt, progress: fingerprint },
			async () => {
				try {
					this.assertToolRegistryAvailable();
					await (await this.parent()).assertChatTurnActive(runId);
					return true;
				} catch {
					return false;
				}
			},
		);
		if (!admission.allowed) {
			this.setState({ ...this.state, recoveryBlockedRunId: runId });
			throw new Error(
				`Native recovery stopped: ${admission.reason}; partial state retained`,
			);
		}
		this.admittedResumptions.add(api.taskId);
	}
	protected async parent(): Promise<ConversationParentPort> {
		const { AgentTediDO } = await import("./do");
		return this.parentAgent(AgentTediDO);
	}
	protected override normalizedFacetWireConfiguration(
		configuration: Record<string, unknown>,
	): Record<string, unknown> {
		const input = configuration as unknown as ConversationTurnConfiguration;
		return {
			...configuration,
			stableSystemPrefix:
				input.stableSystemPrefix &&
				input.system.startsWith(input.stableSystemPrefix)
					? input.stableSystemPrefix
					: null,
			adaptiveRouting: input.adaptiveRouting ?? null,
			observerModelRef: input.observerModelRef ?? null,
			observerDeployment: input.observerDeployment ?? null,
			turnMetadata: input.turnMetadata ?? null,
			executionRestriction:
				resolveTurnExecutionRestriction(
					input.executionRestriction ?? undefined,
					input,
				) ?? null,
			generation: configureFacetGeneration({ runId: null }, input),
		};
	}
	protected selectModelForTurn(): {
		model: TedixSdkModel;
		identity: SelectedConversationModelIdentity;
	} {
		const turnRef =
			(this.state.finalReportStop?.continueWithTools &&
			this.state.finalReportStop.modelRef
				? this.state.finalReportStop.modelRef
				: this.state.modelRef) ?? "";
		const modelRef =
			this.runFallback?.runId === this.state.runId &&
			this.runFallback.from === turnRef
				? this.runFallback.to
				: turnRef;
		const selected = selectChatModelForTurn(
			this.env as unknown as AzureChatEnv,
			modelRef ? { modelRef } : null,
			this.state.aigMetadata ?? undefined,
			undefined,
			this.state.adaptiveRouting,
			this.facetBeforeDispatch(),
			this.state.promptCacheKey,
			{
				load: () =>
					loadTediModelFallback(
						this.env,
						this.state.aigMetadata?.tediId,
						this.state.modelCatalog,
						this.state.aigMetadata?.orgId,
					),
				record: async (step) => {
					await (
						await this.parent()
					).recordModelFallback({ runId: this.requireRunId(), step });
					this.runFallback = {
						runId: this.requireRunId(),
						from: turnRef,
						to: step.to,
					};
					const slash = step.to.indexOf("/");
					this.setState({
						...this.state,
						selectedTurnModels: [
							...(this.state.selectedTurnModels ?? []).slice(0, -1),
							{
								provider: step.to.startsWith("azure-openai/")
									? "azure-openai"
									: "workers-ai",
								model: step.to.startsWith("cloudflare/")
									? step.to
									: step.to.slice(slash + 1),
							},
						],
					});
				},
			},
			this.state.modelCatalog,
		);
		return {
			model: selected.model as TedixSdkModel,
			identity: selected.identity,
		};
	}

	protected summarizeCompaction(
		messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>,
		context: PiContext,
	): Promise<string | null> {
		return conversationProjection.summarizeCompaction.call(
			this,
			messages,
			context,
		);
	}

	protected projection(): PiApplicationProjection {
		return conversationProjection.projection.call(this);
	}

	protected async piExtension(): Promise<Extension> {
		return conversationPiExtension.piExtension.call(this);
	}

	private async checkNativeToolBudget(): Promise<boolean> {
		return conversationBudgets.checkNativeToolBudget.call(this);
	}
	private selectedPiModel(): typeof PI_MODEL {
		const selected = this.selectModelForTurn();
		const ref = `${selected.identity.provider}/${selected.identity.model}`;
		const entry = findCatalogEntry(ref, this.state.modelCatalog?.entries);
		const budget = resolveModelInputBudgetTokens(ref, entry?.contextTokens);
		return { ...PI_MODEL, contextWindow: budget };
	}
	protected piConfiguration(): AgentChange {
		return {
			model: { provider: "tedix", modelId: "selected" },
			instructions: this.state.system ?? FALLBACK_SYSTEM,
			tools:
				this.piRegistry.snapshot().extension("tedix-conversation")?.tools ?? [],
		};
	}
	protected piSettings() {
		return {
			steeringMode: "all" as const,
			// 2s, 4s, 8s: spans a short D1 or service-binding outage.
			retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
			// Native Pi reads settings while opening an empty facet, before a turn
			// loads its catalog. Compaction cannot infer until that turn is configured.
			compaction: this.state.modelCatalog
				? {
						...conversationCompactionSettings(
							this.selectedPiModel().contextWindow,
						),
						...(this.state.executionRestriction ? { enabled: false } : {}),
					}
				: { enabled: false },
		};
	}
	private readonly approvalSinks = new Set<
		(frame: Record<string, unknown>) => void
	>();

	private publishApproval(
		...args: Parameters<typeof conversationApprovals.publishApproval>
	): void {
		return conversationApprovals.publishApproval.call(this, ...args);
	}

	async pendingToolApprovals(): Promise<ToolApproval[]> {
		return conversationApprovals.pendingToolApprovals.call(this);
	}

	async resolveToolApproval(input: {
		approvalId: string;
		approved: boolean;
		userId: string;
	}): Promise<void> {
		return conversationApprovals.resolveToolApproval.call(this, input);
	}
	private requireRunId(): string {
		if (!this.state.runId) throw new Error("Pi turn has no parent run");
		return this.state.runId;
	}

	private stopDelegationBudget(
		...args: Parameters<typeof conversationBudgets.stopDelegationBudget>
	): void {
		return conversationBudgets.stopDelegationBudget.call(this, ...args);
	}

	private toolBudgetFinalReport(): boolean {
		return conversationBudgets.toolBudgetFinalReport.call(this);
	}

	private async checkDelegationBudget(): Promise<boolean> {
		return conversationBudgets.checkDelegationBudget.call(this);
	}

	private assertToolRegistryAvailable(): void {
		return conversationBudgets.assertToolRegistryAvailable.call(this);
	}
	async onPiMessagesCleared(): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				await this.ctx.storage.delete([
					"pi-protected-head:v1",
					"pi-protected-head-ids:v1",
				]);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	completedTurnCount(): number {
		return this.state.turnCount;
	}
	async controlRunSteering(raw: RuntimeRunSteeringInput) {
		return withCoreStore(
			this.env,
			async () => {
				const input = RuntimeRunSteeringInputSchema.parse(raw);
				if (this.state.sessionKey !== input.sessionKey)
					throw new Error("Steering conversation mismatch");
				if (input.action === "enqueue")
					return this.runSteering.enqueue(
						input.runId,
						input.id,
						input.content,
						input.sentByPerson === true,
					);
				if (input.action === "withdraw")
					return this.runSteering.withdraw(input.runId);
				return this.runSteering.inspect(input.runId);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	async stopConversationTurn(runId: string): Promise<void> {
		return withCoreStore(
			this.env,
			async () => {
				const pending = await this.ctx.storage.get<PendingFacetSubmission>(
					"pi-facet-pending-submission",
				);
				if (pending?.configuration.runId !== runId) return;
				const operationId = await this.runningTurnOperation(
					pending.submissionId,
				);
				if (operationId)
					await (await this.nativePiSession()).abort(operationId);
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private async runningTurnOperation(submissionId: string) {
		const session = await this.nativePiSession();
		return (await this.piHarness.pending({ session: session.id })).find(
			(item) =>
				item.status === "running" &&
				(item.operationId === submissionId ||
					item.operationId === `${submissionId}:final-report` ||
					item.operationId.startsWith(`${submissionId}:steer:`)),
		)?.operationId;
	}
	private async waitForSteeredSubmission(
		runId: string,
		submissionId: string,
		previousSteering?: string,
	) {
		let result = await this.waitForSubmission(submissionId);
		// If the model finished without tools, Pi places the queued input
		// after its answer. Keep waiting for that input under this chat turn.
		while (result.status === "completed") {
			const next = await this.runSteering.latestPlacedOperation(runId);
			if (!next || next === previousSteering || next === result.submissionId)
				break;
			result = await this.waitForSubmission(next);
		}
		return result;
	}
	private async configureConversationTurn(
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
							withCoreStore(this.env, () =>
								getModelCatalogConfig(
									coreDb(this.env),
									input.aigMetadata.orgId ?? null,
								),
							),
					);
		const prior = this.state.turnCount;
		const gate = new DelegationBudgetGate(this.ctx.storage);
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
		await this.accounting.enrollDispatch(input.runId, async () => {
			await (await this.parent()).enrollFacetDispatchRun(input.runId);
		});
		const stableSystemPrefix =
			input.stableSystemPrefix &&
			input.system.startsWith(input.stableSystemPrefix)
				? input.stableSystemPrefix
				: null;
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
		this.setState({
			...this.state,
			...input,
			modelCatalog,
			stableSystemPrefix,
			promptCacheKey: cacheIdentity
				? await promptCacheKey(cacheIdentity)
				: null,
			adaptiveRouting: input.adaptiveRouting ?? null,
			observerModelRef: input.observerModelRef ?? null,
			observerDeployment: input.observerDeployment ?? null,
			turnMetadata: input.turnMetadata ?? null,
			executionRestriction: executionRestriction ?? null,
			generation: configureFacetGeneration(this.state, input),
			toolRegistryUnavailableRunId: null,
			budgetStop: null,
			finalReportStop: null,
			lastModelError: null,
			lastToolsOffAnswer: null,
			selectedTurnModels: [],
			imageRefs: [],
		});
		await this.accounting.begin(input.runId);
		await this.configurePiTurn();
		return prior;
	}
	async runConfiguredConversationTurn(
		input: ConfiguredConversationTurn,
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
		return withCoreStore(
			this.env,
			() =>
				this.configuredTurnGate.run(() => this.executeConfiguredTurn(input)),
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private async executeConfiguredTurn(
		input: ConfiguredConversationTurn,
		onReady?: (submissionId: string) => Promise<void>,
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
		const id = input.durableSubmissionId ?? crypto.randomUUID();
		await this.acceptFacetRuntimeTurn({
			runId: input.configuration.runId,
			sessionKey: input.configuration.sessionKey,
			configuration: input.configuration,
			input,
			operationId: id,
		});
		this.readmitToolRegistry();
		await this.recoverPendingSubmission(id);
		const previous = await this.ctx.storage.get<{
			priorTurnCount: number;
			result: ConversationFacetTurnResult;
		}>(`facet-submission-result:${id}`);
		if (previous) return previous;
		if (!(await this.waitUntilStable({ timeout: 30000 })))
			throw new Error("Pi turn configuration is waiting on unfinished work");
		if (input.regenerationOf)
			await this.forkForRegeneration(input.regenerationOf);
		const prior = await this.configureConversationTurn(input.configuration);
		// Clearing a fresh session invokes Pi settings, which need the turn's model.
		if (!input.regenerationOf && input.freshHistory)
			await this.session.clearMessages();
		this.heapProxy = new TurnHeapProxy();
		const text =
			prior === 0 && !input.freshHistory
				? (input.firstTurnText ?? input.text)
				: input.text;
		if (input.images?.length && input.durableSubmissionId)
			throw new Error("Durable image turns require private imageRefs");
		this.setState({ ...this.state, imageRefs: input.imageRefs ?? [] });
		const pending: PendingFacetSubmission = {
			originalUiMessage: input.originalUiMessage,
			configuration: input.configuration,
			submissionId: id,
			priorTurnCount: prior,
			turnInput: { text, imageRefs: input.imageRefs, images: input.images },
		};
		await this.ctx.storage.put("pi-facet-pending-submission", pending);
		await onReady?.(id);
		const result = await this.runSubmittedConversationTurn(pending);
		return { priorTurnCount: prior, result };
	}
	private async recoverPendingSubmission(submissionId: string): Promise<void> {
		const pending = await this.ctx.storage.get<PendingFacetSubmission>(
			"pi-facet-pending-submission",
		);
		if (!pending) return;
		await this.assertFacetRuntimeDispatch();
		if (this.state.runId !== pending.configuration.runId)
			throw new Error(
				"Pending Pi submission lost its original run configuration",
			);
		try {
			await this.runSubmittedConversationTurn(pending);
		} catch (error) {
			// A sealed failure stays pending and already failed its own run. Only a
			// re-drive of that submission re-reads it; a later turn replaces it.
			// A canceled run is never recovered, so a later turn replaces it too.
			if (
				pending.submissionId === submissionId ||
				!(error instanceof Error) ||
				!(
					error.message.startsWith(MODEL_TURN_FAILED_PREFIX) ||
					error.message === canceledChatRunMessage(pending.configuration.runId)
				)
			)
				throw error;
		}
	}
	/**
	 * A configured turn is a parent entry that has just installed this run's
	 * tool registry, so a registry loss recorded by an earlier invocation (a
	 * code-update reset) no longer applies. Without this, the pending submission
	 * recovered after a deploy fails every rebuild of the run.
	 */
	protected readmitToolRegistry(): void {
		if (!this.state.toolRegistryUnavailableRunId) return;
		this.setState({ ...this.state, toolRegistryUnavailableRunId: null });
	}
	/**
	 * A model that stopped with no answer is treated like an unavailable one:
	 * the continuation runs on the next model of the configured fallback
	 * ladder. Seen live: the Auto Router's pick ended app-edit turns twice in a
	 * row with output tokens but no text. No ladder entry keeps the model.
	 */
	private async continuationModelRef(
		primaryRef: string,
	): Promise<string | undefined> {
		// The same policies that disable availability fallback pin this model.
		if (
			this.state.adaptiveRouting?.reproducibility === "fixed-model-required" ||
			this.state.adaptiveRouting?.sovereignty === "residency-bound"
		)
			return undefined;
		try {
			const policy = await loadTediModelFallback(
				this.env,
				this.state.aigMetadata?.tediId,
				this.state.modelCatalog,
				this.state.aigMetadata?.orgId,
			);
			return policy.ladder[primaryRef]?.[0];
		} catch (error) {
			console.warn({
				event: "tedix.pi.continuation_model_unavailable",
				exception: exceptionTopology(error),
			});
			return undefined;
		}
	}
	private async runSubmittedConversationTurn(
		pending: PendingFacetSubmission,
	): Promise<ConversationFacetTurnResult> {
		const at = Date.now();
		const id = pending.submissionId;
		const message: SessionMessage = {
			id: `${id}:user`,
			role: "user",
			parts: [
				{ type: "text", text: pending.turnInput.text },
				...(pending.turnInput.images ?? []).map((image) => ({
					type: "file",
					mediaType: image.mediaType,
					filename: image.fileName,
					url:
						image.kind === "url"
							? image.data
							: `data:${image.mediaType};base64,${image.data}`,
				})),
				...(pending.turnInput.imageRefs ?? []).map((ref) => ({
					type: "file",
					mediaType: ref.mediaType,
					filename: ref.fileName,
					url: workflowImageUri(ref),
				})),
			],
		};
		if (pending.originalUiMessage)
			await this.registerOriginalUiMessage(id, pending.originalUiMessage);
		await this.submitMessages([message], { submissionId: id });
		const terminal = await this.waitForSteeredSubmission(
			pending.configuration.runId,
			id,
		);
		await this.checkDelegationBudget();
		const delegatedStop = this.state.budgetStop?.kind === "delegation_budget";
		// Pi already spent its own retries, and a re-drive reuses this submission
		// id, so it can only re-read the same failure. Seal it with the reason.
		if (terminal.status === "failed" && !delegatedStop)
			throw new Error(
				`${MODEL_TURN_FAILED_PREFIX}${terminal.error ?? "no reason recorded"}`,
			);
		if (!terminal.messageId && !delegatedStop)
			throw new Error("Native Pi submission has no owned answer");
		const owned = terminal.messageId
			? await this.session.getMessage(terminal.messageId)
			: null;
		if ((owned && owned.role !== "assistant") || (!owned && !delegatedStop))
			throw new Error("Native Pi answer ownership mismatch");
		await this.accounting.begin(pending.configuration.runId);
		await this.accounting.assertComplete();
		const text = assistantMessageText(owned?.parts ?? []);
		const ceiling = resolveFacetStepCeiling(this.state.maxSteps);
		const checkpoint = await this.accounting.inspect(
			pending.configuration.runId,
		);
		const rounds = checkpoint.attempts.filter(
			(attempt) => attempt.phase !== "prepared",
		).length;
		if (!this.state.budgetStop && ceiling !== null && rounds >= ceiling)
			this.setState({
				...this.state,
				budgetStop: {
					kind: "step_ceiling",
					reason: `per-turn provider-call ceiling reached (${rounds}/${ceiling} steps)`,
				},
				recoveryBlockedRunId: this.state.runId,
			});
		await this.checkDelegationBudget();
		const stop = this.state.budgetStop;
		const modelError = emptyTurnModelError({
			assistantText: text,
			lastModelError: this.state.lastModelError,
		});
		if (modelError && stop?.kind !== "delegation_budget")
			throw new Error(modelError);
		let report = "";
		const alreadyFinal =
			stop?.kind === "step_ceiling" &&
			text.trim().length > 0 &&
			this.state.lastToolsOffAnswer?.runId === pending.configuration.runId &&
			this.state.lastToolsOffAnswer.textSha256 === (await sha256Hex(text));
		const reportReason = finalReportReason({
			stopReason: alreadyFinal ? null : (stop?.reason ?? null),
			assistantText: text,
		});
		if (alreadyFinal)
			console.info({
				event: "tedix.pi.final_report_reused",
				reason: "step_ceiling",
			});
		if (
			reportReason &&
			(stop?.kind !== "delegation_budget" ||
				isDelegatedToolCallBudgetStop(stop.reason))
		) {
			const finalReportStop: FinalReportStop = finalReportStopFor({
				reason: reportReason,
				stopped: Boolean(stop),
				ceiling,
			});
			if (finalReportStop.continueWithTools && this.selected) {
				const nextModelRef = await this.continuationModelRef(
					selectedModelRef(this.selected.identity),
				);
				if (nextModelRef) finalReportStop.modelRef = nextModelRef;
			}
			this.setState({ ...this.state, finalReportStop });
			const reportId = `${id}:final-report`;
			await this.submitMessages(
				[
					{
						id: `${reportId}:user`,
						role: "user",
						parts: [{ type: "text", text: finalReportPrompt(finalReportStop) }],
					},
				],
				{ submissionId: reportId },
			);
			const settledReport = await this.waitForSteeredSubmission(
				pending.configuration.runId,
				reportId,
				terminal.submissionId,
			);
			if (settledReport.status === "completed" && settledReport.messageId) {
				const answer = await this.session.getMessage(settledReport.messageId);
				report = assistantMessageText(answer?.parts ?? []);
			} else
				console.error("[tedi.pi.final-report]", {
					exception: exceptionTopology(settledReport.error),
				});
			if (finalReportStop.continueWithTools) {
				console.info({
					event: "tedix.pi.empty_answer_continued",
					answered: Boolean(report.trim()),
					model: finalReportStop.modelRef ?? "unchanged",
				});
				if (!report.trim()) report = CONTINUATION_WITHOUT_ANSWER;
			}
			await this.accounting.assertComplete();
			this.setState({ ...this.state, finalReportStop: null });
		}
		const assistantText = composeStoppedTurnText({
			assistantText: text,
			finalReport: report,
			notice: stop ? stoppedTurnNotice(stop.reason) : null,
		});
		const reportError = emptyTurnModelError({
			assistantText,
			lastModelError: this.state.lastModelError,
		});
		if (reportError) throw new Error(reportError);
		const usage = await this.accounting.usage();
		const modelIdentity = attributableConversationModel({
			selectedModels: this.state.selectedTurnModels ?? [],
			hasFreshText: !!assistantText,
			stopped: !!stop,
		});
		const result: ConversationFacetTurnResult = {
			assistantText,
			...(modelIdentity ? { modelIdentity } : {}),
			requestId: id,
			turnCount: pending.priorTurnCount + 1,
			turnMs: Date.now() - at,
			...(usage.totalTokens == null ? {} : { usage }),
			...(stop ? { stopReason: stop.kind } : {}),
		};
		this.ctx.storage.transactionSync(() => {
			this.ctx.storage.kv.put(`facet-submission-result:${id}`, {
				priorTurnCount: pending.priorTurnCount,
				result,
			});
			this.setState({
				...this.state,
				turnCount: Math.max(this.state.turnCount, result.turnCount),
			});
			this.ctx.storage.kv.delete("pi-facet-pending-submission");
		});
		await this.completeFacetRuntimeTurn(pending.configuration.runId, id, {
			result,
			parentRunId: pending.configuration.runId,
			accounting: await this.accounting.inspect(pending.configuration.runId),
		});
		return result;
	}
	/**
	 * Stream UI frames from one native conversation watch. `drain` resolves once
	 * the watch delivered a settled submission, so every frame before it was sent.
	 */
	private async streamNativeFrames(send: (frame: unknown) => void) {
		const projection = createPiEventProjection((entry) =>
			this.projectDisplayMessage(entry),
		);
		const watch = await this.nativeWatch();
		let view = watch.value;
		let advanced: Set<() => void> = new Set();
		for (const frame of projection(view))
			send({ kind: "chunk", body: JSON.stringify(frame) });
		watch.start(async (call) => {
			if (call.kind !== "value") return;
			view = call.value;
			for (const frame of projection(view)) {
				send({ kind: "chunk", body: JSON.stringify(frame) });
				if (frame.type === "text-delta")
					send({ kind: "delta", text: frame.delta });
			}
			const waiters = advanced;
			advanced = new Set();
			for (const resolve of waiters) resolve();
		});
		const ended = watch.closed.then((end) => {
			throw new Error(`Pi conversation watch ended: ${end.kind}`);
		});
		ended.catch(() => {});
		const storage = await this.piHarness.storage();
		return {
			stop: () => watch.stop(),
			drain: async (requestId: string) => {
				for (;;) {
					const next = new Promise<void>((resolve) => advanced.add(resolve));
					const stored = await storage.submissionByRequest(
						view.conversation.id,
						requestId,
						BACKGROUND_CONTEXT,
					);
					if (piViewShowsSettlement(view, stored)) return;
					await Promise.race([next, ended]);
				}
			},
		};
	}
	async streamConfiguredConversationTurn(
		input: ConfiguredConversationTurn,
	): Promise<ReadableStream<Uint8Array>> {
		return withCoreStore(
			this.env,
			async () => {
				const encoder = new TextEncoder();
				let cancelled = false;
				let executing = false;
				return new ReadableStream({
					start: (controller) => {
						const task = (async () => {
							await this.configuredTurnGate.run(async () => {
								let stopEvents: (() => Promise<unknown>) | undefined;
								const approvalSink = (frame: Record<string, unknown>) =>
									send({ kind: "chunk", body: JSON.stringify(frame) });
								let drained: (() => Promise<void>) | undefined;
								let reportDrained: (() => Promise<void>) | undefined;
								const send = (frame: unknown) => {
									if (!cancelled)
										controller.enqueue(
											encoder.encode(JSON.stringify(frame) + "\n"),
										);
								};
								try {
									if (cancelled) return;
									const { result } = await this.executeConfiguredTurn(
										input,
										async (submissionId) => {
											if (cancelled)
												throw new Error(
													"Pi stream cancelled before submission",
												);
											executing = true;
											this.approvalSinks.add(approvalSink);
											// Observe every frame through the exact durable terminal submission.
											// A watch stop discards pending values, so stopping alone is not a drain.
											const frames = await this.streamNativeFrames(send);
											stopEvents = frames.stop;
											drained = () => frames.drain(submissionId);
											reportDrained = () =>
												frames.drain(`${submissionId}:final-report`);
											for (const approval of await this.pendingToolApprovals())
												approvalSink({
													type: "tool-approval-request",
													approvalId: approval.approvalId,
													toolCallId: approval.toolCallId,
												});
										},
									);
									await drained?.();
									if (result.stopReason) await reportDrained?.();
									await stopEvents?.();
									stopEvents = undefined;
									send({
										kind: "done",
										requestId: result.requestId,
										text: result.assistantText,
										turnCount: result.turnCount,
										turnMs: result.turnMs,
										...(result.usage ? { usage: result.usage } : {}),
										...(result.stopReason
											? { stopReason: result.stopReason }
											: {}),
									});
								} catch (error) {
									send({
										kind: "error",
										message:
											error instanceof Error ? error.message : String(error),
									});
								} finally {
									await stopEvents?.();
									this.approvalSinks.delete(approvalSink);
									executing = false;
									if (!cancelled) controller.close();
								}
							});
						})();
						this.ctx.waitUntil(task);
					},
					cancel: async () => {
						cancelled = true;
						if (executing) await this.cancelPiTurn();
					},
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	/** Reattach to an existing owned operation; never submits/reconfigures a new turn. */
	async resumeConfiguredConversationTurn(
		submissionId?: string,
	): Promise<ReadableStream<Uint8Array> | null> {
		return withCoreStore(
			this.env,
			async () => {
				const pending = await this.ctx.storage.get<PendingFacetSubmission>(
					"pi-facet-pending-submission",
				);
				if (!pending || (submissionId && pending.submissionId !== submissionId))
					return null;
				if (pending.configuration.runId !== this.state.runId)
					throw new Error("Pi resume lost its authenticated run configuration");
				const encoder = new TextEncoder();
				let cancelled = false;
				const context: PiContext = BACKGROUND_CONTEXT;
				return new ReadableStream({
					start: (controller) => {
						const task = (async () => {
							const send = (frame: unknown) => {
								if (!cancelled)
									controller.enqueue(
										encoder.encode(JSON.stringify(frame) + "\n"),
									);
							};
							const approvalSink = (frame: Record<string, unknown>) =>
								send({ kind: "chunk", body: JSON.stringify(frame) });
							this.approvalSinks.add(approvalSink);
							const frames = await this.streamNativeFrames(send);
							try {
								for (const approval of await this.pendingToolApprovals())
									send({
										kind: "chunk",
										body: JSON.stringify({
											type: "tool-approval-request",
											approvalId: approval.approvalId,
											toolCallId: approval.toolCallId,
										}),
									});
								const completed = await this.configuredTurnGate.run(
									async () => {
										const cached = await this.ctx.storage.get<{
											priorTurnCount: number;
											result: ConversationFacetTurnResult;
										}>(`facet-submission-result:${pending.submissionId}`);
										if (cached) return cached;
										const active =
											await this.ctx.storage.get<PendingFacetSubmission>(
												"pi-facet-pending-submission",
											);
										if (active?.submissionId !== pending.submissionId)
											throw new Error(
												"Resumed Pi submission receipt is missing",
											);
										return {
											priorTurnCount: pending.priorTurnCount,
											result: await this.runSubmittedConversationTurn(active),
										};
									},
								);
								await frames.drain(pending.submissionId);
								if (completed.result.stopReason)
									await frames.drain(`${pending.submissionId}:final-report`);
								await frames.stop();
								const result = completed.result;
								send({
									kind: "done",
									requestId: result.requestId,
									text: result.assistantText,
									turnCount: result.turnCount,
									turnMs: result.turnMs,
									...(result.usage ? { usage: result.usage } : {}),
									...(result.stopReason
										? { stopReason: result.stopReason }
										: {}),
								});
							} catch (error) {
								send({
									kind: "error",
									message:
										error instanceof Error ? error.message : String(error),
								});
							} finally {
								await frames.stop();
								this.approvalSinks.delete(approvalSink);
								if (!cancelled) controller.close();
							}
						})();
						this.ctx.waitUntil(task);
					},
					cancel: async () => {
						cancelled = true;
						const active = await this.ctx.storage.get<PendingFacetSubmission>(
							"pi-facet-pending-submission",
						);
						if (active?.submissionId === pending.submissionId)
							await this.cancelPiTurn();
					},
				});
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}
	private async compactedModelMessages(
		messages: readonly Message[],
	): Promise<readonly Message[]> {
		const context: PiContext = BACKGROUND_CONTEXT;
		const view = await (await this.nativeConversation()).context(context);
		const nativeHead = view.head;
		if (!nativeHead || nativeHead.kind !== "pi.compaction") return messages;
		const summaryMessage = nativeHead.model?.[0];
		if (!summaryMessage || summaryMessage.role !== "user")
			throw new Error("Native compaction has no summary contribution");
		const content =
			typeof summaryMessage.content === "string"
				? summaryMessage.content
				: summaryMessage.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("");
		const marker = content.match(/\[(tedix-compaction:\d+)\]/)?.[1];
		if (!marker)
			throw new Error("Native compaction lacks protected-role bridge");
		const bridge = await this.ctx.storage.get<{
			head: Message[];
			tail: Message[];
		}>(`pi-compaction-bridge:${marker}`);
		if (!bridge)
			throw new Error("Native compaction protected-role bridge missing");
		const index = messages.findIndex(
			(message) => JSON.stringify(message) === JSON.stringify(summaryMessage),
		);
		if (index < 0)
			throw new Error("Native summary is absent from dispatch context");
		return [
			...messages.slice(0, index),
			...bridge.head,
			messages[index]!,
			...bridge.tail,
			...messages.slice(index + 1),
		];
	}
	private imageBridge(): PiImageBridge {
		return new PiImageBridge(this.ctx.storage, this.env.TEDI_STORAGE, () => {
			const tediId = this.state.aigMetadata?.tediId,
				orgId = this.state.aigMetadata?.orgId;
			if (!tediId || !orgId)
				throw new Error(
					"Native image context has no authenticated tenant/tedi",
				);
			return { tediId, orgId };
		});
	}
}
