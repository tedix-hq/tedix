import { conversationStreams } from "./conversation-facet-streams";
import { conversationSubmissions } from "./conversation-facet-submissions";
import {
	conversationProjection,
	FALLBACK_SYSTEM,
	PI_MODEL,
} from "./conversation-facet-projection";
import {
	conversationApprovals,
	type ToolApproval,
} from "./conversation-facet-approvals";
import {
	conversationBudgets,
	createConversationTurnAccounting,
} from "./conversation-facet-budgets";
import {
	normalizeConversationFacetWireConfiguration,
	type ConfiguredConversationTurn,
	type PendingFacetSubmission,
} from "./conversation-facet-configuration";
import {
	EMPTY_CONVERSATION_FACET_STATE,
	type ConversationFacetState,
	type ConversationFacetTurnResult,
} from "./conversation-facet-state";
import { conversationPiExtension } from "./conversation-facet-pi-extension";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { RunSteering } from "./run-steering";
import { steeringTextForRun } from "./turn-trust";
import {
	RuntimeRunSteeringInputSchema,
	type RuntimeRunSteeringInput,
} from "@tedix/api-contract/schemas/kernel-run-control";
import { resolveModelInputBudgetTokens } from "./model-input-budget";
import { findCatalogEntry } from "@tedix/api-contract/schemas/model-catalog";
import { type Message } from "@earendil-works/pi-ai";
import {
	type Extension,
	type AgentChange,
	type HookApi,
	LiveDoc,
} from "@earendil-works/pi-durable";
import { conversationCompactionSettings } from "./pi-compaction";
import {
	admitTediNativeRecovery,
	nativeColdResumeBudgetKey,
	nativeRecoveryIncidentKey,
} from "./pi-recovery";
import { PiAgent } from "./pi-agent";
import { PiImageBridge } from "./pi-event-projection";
import type { PiApplicationProjection, PiContext } from "./pi-types";
import { type TedixSdkModel } from "./pi-model";

import { selectChatModelForTurn } from "./turn-model-selection";
import { loadTediModelFallback } from "./model-fallback";
import { type SelectedConversationModelIdentity } from "./turn-model-attribution";
import { FacetTurnGate } from "./facet-turn-gate";
import { TurnHeapProxy } from "./turn-heap-proxy";
import { type AzureChatEnv } from "./llm";
import { logStorageResetsAtEntries } from "./storage-reset-log";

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
	initialState = EMPTY_CONVERSATION_FACET_STATE;
	protected override facetAdmissionClassName(): string | null {
		return "ConversationFacet";
	}
	private readonly configuredTurnGate = new FacetTurnGate();
	private readonly runSteering = new RunSteering({
		load: async (runId) =>
			(await this.ctx.storage.get(`run-steering:${runId}`)) ?? [],
		save: (runId, receipts) =>
			this.ctx.storage.put(`run-steering:${runId}`, receipts),
		clear: async (runId) => {
			await this.ctx.storage.delete(`run-steering:${runId}`);
		},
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
	private readonly accounting = createConversationTurnAccounting(
		this.ctx.storage,
		() => this.parent(),
	);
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
			const key = nativeRecoveryIncidentKey(runId);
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
			const key = nativeColdResumeBudgetKey(runId, api.taskId);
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
		return normalizeConversationFacetWireConfiguration(configuration);
	}
	private turnModelRefs(): { turnRef: string; modelRef: string } {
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
		return { turnRef, modelRef };
	}
	protected selectModelForTurn(): {
		model: TedixSdkModel;
		identity: SelectedConversationModelIdentity;
	} {
		const { turnRef, modelRef } = this.turnModelRefs();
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
	private piModelCache?: {
		modelRef: string;
		routing: unknown;
		catalog: unknown;
		model: typeof PI_MODEL;
	};
	/**
	 * Pi reads settings and its model catalog about a hundred times per model
	 * round. Building a provider model each time cost most of a round's CPU, so
	 * keep the result until an input that decides the selection changes.
	 */
	private selectedPiModel(): typeof PI_MODEL {
		const { modelRef } = this.turnModelRefs();
		const routing = this.state.adaptiveRouting;
		const catalog = this.state.modelCatalog;
		const cached = this.piModelCache;
		if (
			cached?.modelRef === modelRef &&
			cached.routing === routing &&
			cached.catalog === catalog
		)
			return cached.model;
		const selected = this.selectModelForTurn();
		const ref = `${selected.identity.provider}/${selected.identity.model}`;
		const entry = findCatalogEntry(ref, catalog?.entries);
		const budget = resolveModelInputBudgetTokens(ref, entry?.contextTokens);
		const model = { ...PI_MODEL, contextWindow: budget };
		this.piModelCache = { modelRef, routing, catalog, model };
		return model;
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
					...(await this.ctx.storage.list({ prefix: "run-steering:" })).keys(),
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
				try {
					const pending = await this.ctx.storage.get<PendingFacetSubmission>(
						"pi-facet-pending-submission",
					);
					if (pending?.configuration.runId !== runId) return;
					const operationId = await this.runningTurnOperation(
						pending.submissionId,
					);
					if (operationId)
						await (await this.nativePiSession()).abort(operationId);
				} finally {
					await this.runSteering.clear(runId);
				}
			},
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	override async cancelPiTurn(): Promise<void> {
		await super.cancelPiTurn();
		if (this.state.runId) await this.runSteering.clear(this.state.runId);
	}

	private async runningTurnOperation(
		...args: Parameters<typeof conversationSubmissions.runningTurnOperation>
	) {
		return conversationSubmissions.runningTurnOperation.call(this, ...args);
	}

	private async waitForSteeredSubmission(
		...args: Parameters<typeof conversationSubmissions.waitForSteeredSubmission>
	) {
		return conversationSubmissions.waitForSteeredSubmission.call(this, ...args);
	}

	private async configureConversationTurn(
		...args: Parameters<
			typeof conversationSubmissions.configureConversationTurn
		>
	): Promise<number> {
		return conversationSubmissions.configureConversationTurn.call(
			this,
			...args,
		);
	}

	async runConfiguredConversationTurn(
		input: ConfiguredConversationTurn,
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
		return conversationSubmissions.runConfiguredConversationTurn.call(
			this,
			input,
		);
	}

	private async executeConfiguredTurn(
		...args: Parameters<typeof conversationSubmissions.executeConfiguredTurn>
	): Promise<{ priorTurnCount: number; result: ConversationFacetTurnResult }> {
		return conversationSubmissions.executeConfiguredTurn.call(this, ...args);
	}

	private async recoverPendingSubmission(
		...args: Parameters<typeof conversationSubmissions.recoverPendingSubmission>
	): Promise<void> {
		return conversationSubmissions.recoverPendingSubmission.call(this, ...args);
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

	private async continuationModelRef(
		...args: Parameters<typeof conversationSubmissions.continuationModelRef>
	): Promise<string | undefined> {
		return conversationSubmissions.continuationModelRef.call(this, ...args);
	}

	private async runSubmittedConversationTurn(
		...args: Parameters<
			typeof conversationSubmissions.runSubmittedConversationTurn
		>
	): Promise<ConversationFacetTurnResult> {
		return conversationSubmissions.runSubmittedConversationTurn.call(
			this,
			...args,
		);
	}

	private async streamNativeFrames(
		...args: Parameters<typeof conversationStreams.streamNativeFrames>
	) {
		return conversationStreams.streamNativeFrames.call(this, ...args);
	}

	async streamConfiguredConversationTurn(
		input: ConfiguredConversationTurn,
	): Promise<ReadableStream<Uint8Array>> {
		return conversationStreams.streamConfiguredConversationTurn.call(
			this,
			input,
		);
	}

	async resumeConfiguredConversationTurn(
		submissionId?: string,
	): Promise<ReadableStream<Uint8Array> | null> {
		return conversationStreams.resumeConfiguredConversationTurn.call(
			this,
			submissionId,
		);
	}

	private async compactedModelMessages(
		...args: Parameters<typeof conversationStreams.compactedModelMessages>
	): Promise<readonly Message[]> {
		return conversationStreams.compactedModelMessages.call(this, ...args);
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

logStorageResetsAtEntries(ConversationFacet, "ConversationFacet", (facet) => ({
	tediId: facet.state.aigMetadata?.tediId,
	facetName: facet.name,
}));
