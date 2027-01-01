import { APPLIED_AFTER_CARD, WAITS_ON_CARD } from "./turn-tool-results";
import type { BillingReadPosition } from "@tedix/api-contract/utils/billing-read-counts";
import type { ActivityPageInput } from "./workspace-rpc";
import { countWorkspaceBillingReads } from "./workspace-billing-reads";
import { countWorkspaceSavedTurns } from "./workspace-saved-turns";
import { exportMemoryBundle } from "@tedix/agent-governance/memory-transfer";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import { withWorkspaceCoreStore } from "./core-store";
import { readWorkspaceMemoryPolicy } from "./workspace-memory-policy";
import { memberAgentDefaults } from "./member-agent-defaults";
import { isInterruptionCheck } from "./test-chat-interruption";
import { isAgentBrowserTurn } from "./workspace-turn-input";
import { admittedBackgroundModel } from "./workspace-turn-models";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./accountability-adapter";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type {
	ChangeRecord,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import { type WorkspaceEnv, type WorkspaceScope } from "./env";
import type { ModelPort } from "./model";
import type { BackgroundModelRoute } from "./model-catalog";
import {
	piApprovalKey,
	type PiApprovalRegistration,
	type PiApprovalWait,
} from "./workspace-pi-alarm";
import { WorkspaceResumeAccessUnavailableError } from "./workspace-turn-execute";
import { piCheckpointKey } from "./workspace-pi-checkpoint";
import type { RunnerTurnPort } from "./runner-model";
import { type RunnerCall, runnerCallKey } from "./workspace-turn-models";
import type { TurnPlan } from "./workspace-plan-types";
import type { TurnProgress } from "./turn-result";
import type { FetchFn } from "./web";
import type { WorkspaceUsage } from "./workspace-activity-projection";
import type { TurnRow } from "./workspace-chat-rows";
import type { CodeRunEffects, LoopEvent } from "./turn-code-run";
import { unknownActionResult } from "./call-failure";
import type { ScriptReply } from "./workspace-binding-call";
import { WorkspaceDoChatRpc } from "./workspace-do-chat-rpc";
import { wireWorkspaceDo, type WorkspaceServices } from "./workspace-do-wiring";

export class WorkspaceDO extends WorkspaceDoChatRpc {
	/** The object's services, built once by `wireWorkspaceDo`. */
	protected readonly svc: WorkspaceServices;

	constructor(ctx: DurableObjectState, env: WorkspaceEnv) {
		super(ctx, env, env.WORKSPACE);
		this.svc = wireWorkspaceDo(ctx, env, {
			db: this.db as TenantStoreDb,
			bindScope: this.bindScope.bind(this),
			importRowsSync: this.importRowsSync.bind(this),
			turn: this.#turn.bind(this),
			sendTurn: this.sendTurn.bind(this),
			awaitTurn: this.awaitTurn.bind(this),
			cancelTurn: this.cancelTurn.bind(this),
			readChangeRecords: this.readChangeRecords.bind(this),
			readEvents: this.readEvents.bind(this),
			renameConversation: this.renameConversation.bind(this),
			archiveConversation: this.archiveConversation.bind(this),
			deleteConversation: this.deleteConversation.bind(this),
			decideApprovals: this.decideApprovals.bind(this),
			setApprovalMode: this.setApprovalMode.bind(this),
			listConversationTurnIds: this.listConversationTurnIds.bind(this),
			transferOutput: this.transferOutput.bind(this),
			subscribeConversationToWork: this.subscribeConversationToWork.bind(this),
			pushActivity: this.pushActivity.bind(this),
			projectUsage: this.projectUsage.bind(this),
			projectEvent: this.projectEvent.bind(this),
			projectAction: this.projectAction.bind(this),
			projectOutput: this.projectOutput.bind(this),
			refreshModelCatalog: this.refreshModelCatalog.bind(this),
			configuredModels: this.configuredModels.bind(this),
			personChatModelRef: this.personChatModelRef.bind(this),
			webFetch: this.webFetch.bind(this),
			accountService: this.accountService.bind(this),
			excludedWorkspaceWorkProject:
				this.excludedWorkspaceWorkProject.bind(this),
			connectionSetup: this.connectionSetup.bind(this),
			machineService: this.machineService.bind(this),
			personService: this.personService.bind(this),
			usageService: this.usageService.bind(this),
			settingsService: this.settingsService.bind(this),
			teamService: this.teamService.bind(this),
			chatDestinationService: this.chatDestinationService.bind(this),
			workspaceManagementService: this.workspaceManagementService.bind(this),
			workspaceFileAction: this.workspaceFileAction.bind(this),
			workspaceWorkAction: this.workspaceWorkAction.bind(this),
			workspaceChatAction: this.workspaceChatAction.bind(this),
			publishAppDraft: this.publishAppDraft.bind(this),
			discardAppDraft: this.discardAppDraft.bind(this),
			saveWorkspaceImage: this.saveWorkspaceImage.bind(this),
			generateWorkspaceImage: this.generateWorkspaceImage.bind(this),
			listAppOperations: this.listAppOperations.bind(this),
			runAppOperation: this.runAppOperation.bind(this),
			modelFor: this.modelFor.bind(this),
			titleModelFor: this.titleModelFor.bind(this),
			backgroundModelRoute: this.backgroundModelRoute.bind(this),
			backgroundModel: this.backgroundModel.bind(this),
			runnerTurnPort: this.runnerTurnPort.bind(this),
		});
		this.svc.approvals.recoverInterrupted();
		this.svc.journal.markUnknown();
		this.svc.alarm.wake();
	}

	/** Counts only; see `workspace-saved-turns.ts`. */
	savedTurnCounts(after?: string) {
		return countWorkspaceSavedTurns(this.ctx, after);
	}

	/** Takes quoted billing answers out as it counts; returns counts only. */
	billingReadCounts(from?: BillingReadPosition) {
		return countWorkspaceBillingReads(this.ctx, from);
	}

	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return this.svc.activity.exportChangeRecords(scope, query);
	}

	/** The workspace's memory as a portable bundle; the api checks who may export. */
	exportMemory(scope: WorkspaceScope) {
		this.bindScope(scope);
		return exportMemoryBundle(this.svc.memory);
	}

	async readBrief(
		scope: WorkspaceScope,
		userId?: string,
	): Promise<WorkspaceBrief> {
		this.bindScope(scope);
		const owner =
			userId &&
			(await withWorkspaceCoreStore(this.env, this.ctx, () =>
				this.svc.policy.onlyOpenableBy(scope, userId),
			).catch(() => false));
		if (!owner) return this.svc.memory.brief();
		const [policy, defaults] = await withWorkspaceCoreStore(
			this.env,
			this.ctx,
			() =>
				Promise.all([
					readWorkspaceMemoryPolicy(this.env, scope),
					memberAgentDefaults(this.env, scope, userId).catch(() => undefined),
				]),
		);
		return this.svc.memory.brief({
			id: userId,
			policy,
			privateLearning: defaults?.privateLearning,
		});
	}

	async setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: WorkspaceMemoryMode,
	) {
		this.bindScope(scope);
		const allowed = await withWorkspaceCoreStore(this.env, this.ctx, () =>
			this.svc.policy.onlyOpenableBy(scope, userId),
		);
		return allowed ? this.svc.memory.setMemoryMode(mode, userId) : null;
	}

	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	) {
		this.bindScope(scope);
		return this.svc.memory.reviewBrief(revisionId, decision, {
			id: userId,
			kind: "user",
			organizationId: scope.organizationId,
		});
	}

	importMemoryRevisions(scope: WorkspaceScope, revisions: MemoryRevision[]) {
		this.bindScope(scope);
		return this.ctx.storage.transactionSync(() =>
			this.svc.memory.importRevisions(revisions),
		);
	}

	readChangeRecords(
		scope: WorkspaceScope,
		query: ChangeRecordQuery = {},
	): Promise<ChangeRecord[]> {
		return this.svc.activity.readChangeRecords(scope, query);
	}

	callBinding(
		scope: WorkspaceScope,
		input: {
			turnId: string;
			runId: string;
			callKey: string;
			binding: string;
			method: string;
			args: unknown[];
		},
	): Promise<ScriptReply> {
		return this.svc.stagedCalls.callBinding(scope, input);
	}

	/** Facet callback: messages a turn running elsewhere has finished. */
	saveTurnProgress(
		scope: WorkspaceScope,
		turnId: string,
		progress: TurnProgress,
		sequence?: number,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (!turn || turn.status !== "running") return;
		this.svc.turnRecords.saveProgress(
			turn.conversation_id,
			turnId,
			progress,
			sequence,
		);
	}

	/**
	 * A turn is about to run code: from now on only this run's calls are
	 * accepted for the turn. A turn runs one piece of code at a time.
	 */
	startCodeRun(
		scope: WorkspaceScope,
		turnId: string,
		runId: string,
		supportsImages: boolean,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (
			turn &&
			isAgentBrowserTurn(turn.actor_kind, turn.actor_id) &&
			!isInterruptionCheck(this.svc.store, turnId)
		)
			throw new Error("This test chat can only write a reply.");
		// A run's report carries the run's own words: it may not act on them.
		if (this.svc.runReports.reportsRun(turnId))
			throw new Error(
				"This reply only reports results: it cannot run code. Write the reply.",
			);
		if (turn?.status === "running") {
			const previous = this.svc.codeRuns.get(turnId);
			if (previous && previous.id !== runId)
				this.svc.journal.markUnknown(previous.id);
			this.svc.codeRuns.set(turnId, {
				id: runId,
				supportsImages,
				files: [],
				imageAttachments: [],
			});
		}
	}

	/**
	 * The turn stopped waiting for this run: its later calls are refused.
	 * `paused`: every call it still waits for needs an approval, and the same
	 * script goes on after a decision.
	 */
	async endCodeRun(
		scope: WorkspaceScope,
		turnId: string,
		runId: string,
		operationId?: string,
		paused = false,
	): Promise<CodeRunEffects | undefined> {
		this.bindScope(scope);
		const run = this.svc.codeRuns.get(turnId);
		if (run?.id !== runId) return;
		this.svc.codeRuns.delete(turnId);
		const unknownCalls = this.svc.journal.unknownCalls(
			turnId,
			runId,
			operationId,
		);
		const { journal } = this.svc;
		const open =
			operationId === undefined
				? []
				: journal.openApprovals(turnId, operationId);
		if (!paused && operationId !== undefined)
			journal.releaseHeld(turnId, operationId);
		return {
			...(unknownCalls.length ? { unknownCalls } : {}),
			...(paused
				? { waitsFor: open.map(({ approval_id }) => approval_id) }
				: {
						waitsOnCard: this.svc.staged
							.pendingOfTurn(turnId)
							.map(({ title }) => `${WAITS_ON_CARD} ${title}`),
						// Decisions made while the script ran, which its own result may
						// leave out.
						unread: open
							.filter(({ status }) => status !== "held")
							.map(({ tool, result }) =>
								`Decided while this script ran: ${tool}: ${result ?? unknownActionResult}`.slice(
									0,
									2_000,
								),
							),
						// A replayed call returns like any other, so say its card is done.
						applied:
							operationId === undefined
								? []
								: journal
										.approvalCalls(turnId, operationId)
										.filter(
											({ approval_id }) =>
												this.svc.approvals.status(approval_id) === "applied",
										)
										.map(({ tool }) => `${APPLIED_AFTER_CARD} ${tool}`),
					}),
			files: await Promise.all(run.files.map((read) => read())),
			imageAttachments: run.imageAttachments,
		};
	}

	/** Facet callback: an event produced while the turn ran elsewhere. */
	appendTurnEvent(
		scope: WorkspaceScope,
		turnId: string,
		event: LoopEvent,
	): void {
		this.bindScope(scope);
		const turn = this.#turn(turnId);
		if (!turn) return;
		this.svc.turnRecords.emitLoopEvent(turn.conversation_id, turnId, event);
	}

	/** Internal callbacks for the per-conversation Pi facet. */
	scheduleWorkspacePiWake(
		scope: WorkspaceScope,
		conversationId: string,
		due: number | null,
	) {
		this.bindScope(scope);
		// Sent before the chat was deleted; there is nothing left to wake.
		if (!this.svc.conversations.hasConversation(scope, conversationId)) return;
		return this.svc.alarmDeadlines.schedulePiWake(conversationId, due);
	}

	async #checkWorkspacePiTurn(scope: WorkspaceScope, turnId: string) {
		this.bindScope(scope);
		let accessAvailable = true;
		try {
			await this.svc.turnExecution.checkPiAccess(turnId);
		} catch (error) {
			if (!(error instanceof WorkspaceResumeAccessUnavailableError)) {
				// A parked turn has no executor to report a denial.
				this.svc.alarm.failTurn(turnId, error);
				await this.svc.scheduleAlarm(Date.now());
				throw error;
			}
			accessAvailable = false;
		}
		if (
			this.#turn(turnId)?.status !== "running" ||
			this.ctx.storage.kv.get(piCheckpointKey(turnId)) === undefined
		)
			throw new Error("Workspace Pi turn is no longer admitted");
		return accessAvailable;
	}

	async assertWorkspacePiTurn(scope: WorkspaceScope, turnId: string) {
		if (!(await this.#checkWorkspacePiTurn(scope, turnId)))
			throw new WorkspaceResumeAccessUnavailableError();
	}

	async workspacePiApprovalProgress(
		scope: WorkspaceScope,
		turnId: string,
		wait: PiApprovalWait,
		reply: string,
	) {
		if (!(await this.#checkWorkspacePiTurn(scope, turnId))) {
			const key = piApprovalKey(turnId);
			const parked = this.svc.store.get<PiApprovalRegistration>(key);
			if (parked?.pending && parked.taskId === wait.taskId) {
				// Keep the wait registered so a decision can still wake it.
				this.svc.store.put(key, { ...parked, signalKey: wait.signalKey });
				return { pending: true, retryAccess: true } as const;
			}
			throw new WorkspaceResumeAccessUnavailableError();
		}
		const state = this.svc.approvals.piApprovalProgress(
			this.#turn(turnId)!,
			wait,
			reply,
		);
		if (!state.pending) await this.svc.scheduleAlarm(Date.now());
		return state;
	}

	/** A script waits at calls that need approval. Answers when it may go on. */
	async workspacePiScriptProgress(
		scope: WorkspaceScope,
		turnId: string,
		wait: Omit<PiApprovalWait, "approvalId">,
		script: { operationId: string; approvalIds: string[]; since: number },
	) {
		if (!(await this.#checkWorkspacePiTurn(scope, turnId))) {
			// Keep the wait registered so a decision can still wake it.
			this.svc.store.put<PiApprovalRegistration>(piApprovalKey(turnId), {
				...wait,
				approvalId: script.approvalIds[0]!,
				pending: true,
			});
			return { pending: true, retryAccess: true } as const;
		}
		const state = this.svc.approvals.scriptProgress(
			this.#turn(turnId)!,
			wait,
			script,
		);
		if (!state.pending) await this.svc.scheduleAlarm(Date.now());
		return state;
	}

	/**
	 * A turn is about to call its model. Nothing is saved, shown or read for a
	 * turn that is no longer admitted. Answers with the messages sent while it
	 * worked, when asked.
	 */
	async beginWorkspacePiModelCall(
		scope: WorkspaceScope,
		turnId: string,
		call: {
			progress?: TurnProgress;
			sequence?: number;
			/** The model to name in the chat. */
			model?: string;
			takeMessages: boolean;
			/** The same call was cut off before; its reply starts again. */
			restarted: boolean;
		},
	) {
		await this.assertWorkspacePiTurn(scope, turnId);
		this.svc.turnRecords.beginReply(turnId, call.restarted);
		if (call.progress)
			this.saveTurnProgress(scope, turnId, call.progress, call.sequence);
		if (call.model)
			this.appendTurnEvent(scope, turnId, {
				type: "model_started",
				data: { model: call.model },
			});
		return call.takeMessages
			? this.svc.queue.readQueuedMessages(scope, turnId)
			: [];
	}

	async workspacePiRunnerQueue(
		scope: WorkspaceScope,
		turnId: string,
		turn: Parameters<RunnerTurnPort["queue"]>[0],
	) {
		await this.assertWorkspacePiTurn(scope, turnId);
		const { plan } = this.svc.turnExecution.piCheckpoint(turnId)!;
		const queued = await this.runnerTurnPort(plan).queue(turn);
		if (queued.status === "queued" && plan.memberId) {
			this.svc.store.put(runnerCallKey(turnId), {
				organizationId: scope.organizationId,
				workspaceId: scope.workspaceId,
				userId: plan.memberId,
				callId: queued.callId,
			} satisfies RunnerCall);
			// Stop was pressed while the message was on its way to the computer.
			if (this.#turn(turnId)?.status !== "running")
				this.svc.turnModels.stopRunnerCall(turnId);
		}
		return queued;
	}

	async workspacePiRunnerRead(
		scope: WorkspaceScope,
		turnId: string,
		callId: string,
	) {
		await this.assertWorkspacePiTurn(scope, turnId);
		const read = await this.runnerTurnPort(
			this.svc.turnExecution.piCheckpoint(turnId)!.plan,
		).read(callId);
		// It ended: there is nothing left to stop.
		if (
			read.status === "call" &&
			read.callStatus !== "pending" &&
			read.callStatus !== "claimed"
		)
			this.svc.store.delete(runnerCallKey(turnId));
		return read;
	}

	async workspacePiRunnerState(
		scope: WorkspaceScope,
		turnId: string,
		machine: string,
		state: "waiting" | "answering" | "away",
	) {
		await this.assertWorkspacePiTurn(scope, turnId);
		this.svc.events.append(this.#turn(turnId)!.conversation_id, {
			type: "turn.runner",
			turnId,
			machine,
			state,
		});
	}

	override async alarm(alarmInfo?: AlarmInvocationInfo) {
		await this.svc.alarmDeadlines.dispatch(this.svc.running.size > 0);
		return this.svc.alarm.alarm(alarmInfo);
	}

	protected pushActivity(scope: WorkspaceScope) {
		return this.svc.activity.pushActivity(scope);
	}

	protected projectUsage(
		scope: WorkspaceScope,
		counts: WorkspaceUsage,
	): Promise<void> {
		return this.svc.activity.projectUsage(scope, counts);
	}

	protected projectEvent(event: WorkspaceChangeInput): Promise<void> {
		return this.svc.activity.projectEvent(event);
	}

	protected projectAction(
		scope: WorkspaceScope,
		record: ChangeRecord,
	): Promise<void> {
		return this.svc.activity.projectAction(scope, record);
	}

	replayActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.svc.activity.replayActivity(scope, input);
	}

	reconcileActivity(scope: WorkspaceScope, input: ActivityPageInput = {}) {
		return this.svc.activity.reconcileActivity(scope, input);
	}

	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		return this.svc.projection.refreshOutputProjection(scope, outputId);
	}

	protected projectOutput(scope: WorkspaceScope, outputId: string) {
		return this.svc.projection.projectOutput(scope, outputId);
	}

	#turn(turnId: string): TurnRow | undefined {
		return this.svc.store.exec<TurnRow>(
			"SELECT * FROM turns WHERE turn_id = ?",
			turnId,
		)[0];
	}

	/**
	 * Reread the published model catalog, narrowed to the organization's
	 * enabled providers, at most once a minute.
	 */
	protected refreshModelCatalog(organizationId: string): Promise<void> {
		return this.svc.turnModels.refreshModelCatalog(organizationId);
	}

	protected configuredModels() {
		return this.svc.turnModels.configuredModels();
	}

	/** The default for a person's chat: the organization's choice, else the platform's. */
	protected personChatModelRef(): string | undefined {
		return this.svc.turnModels.personChatModelRef();
	}

	/** Outbound fetch for `web.fetch`; a test subclass serves fixed pages. */
	protected webFetch(): FetchFn | undefined {
		return undefined;
	}

	/** The model a turn streams from; a test subclass returns a scripted one. */
	protected modelFor(plan: TurnPlan): ModelPort {
		return this.svc.turnModels.modelFor(plan);
	}

	/** The model that names a new conversation; null skips naming. */
	protected titleModelFor(plan: TurnPlan): Promise<ModelPort | null> {
		return this.svc.turnModels.titleModelFor(plan);
	}

	/** The organization's background model; a test subclass supplies its own policy. */
	protected backgroundModelRoute(
		organizationId: string,
	): Promise<BackgroundModelRoute | null> {
		return this.svc.turnModels.backgroundModelRoute(organizationId);
	}

	/** The organization's background model, admitted; a test subclass returns a scripted one. */
	protected backgroundModel(
		plan: TurnPlan,
		route: BackgroundModelRoute,
	): ModelPort {
		return admittedBackgroundModel(this.env, this.ctx, plan, route);
	}

	/** Asks the sender's own computer to answer; a test subclass returns a scripted one. */
	protected runnerTurnPort(plan: TurnPlan): RunnerTurnPort {
		return this.svc.turnModels.runnerTurnPort(plan);
	}
}
