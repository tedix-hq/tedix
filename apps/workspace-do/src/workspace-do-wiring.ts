import { createWorkspaceMemoryCuration } from "./workspace-memory-curation";
import type { WorkspaceDoHost } from "./workspace-do-host";
import { initializeWorkspaceStorage } from "./workspace-do-storage";
import { createWorkspaceTurnReads } from "./workspace-turn-reads";
import { createWorkspaceAlarm } from "./workspace-alarm";
import { createWorkspaceDataPorts } from "./workspace-data-ports";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import { createDocumentSuggestionFollow } from "./document-suggestion-follow";
import { createWorkspaceToolServices } from "./workspace-do-tools";
import type {
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import { createWorkspaceChatParts } from "./workspace-chat-parts";
import { createWorkspaceConversationMove } from "./workspace-conversation-move";
import { createWorkspaceConversations } from "./workspace-conversations";
import { createWorkspaceConversationHistory } from "./workspace-conversation-history";
import { createWorkspaceConversationWork } from "./workspace-conversation-work";
import { createWorkspaceRunReports } from "./workspace-run-reports";
import { createTediApprovalAnswers } from "./workspace-tedi-approval-answers";
import { createInvestigationOffers } from "./workspace-investigation-offers";
import {
	assertWorkspaceGuestTedi,
	workspaceSessionAccess,
} from "./session-access";
import { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import { createWorkspaceOutputServices } from "./workspace-do-outputs";
import { createWorkspaceMessageQueue } from "./workspace-message-queue";
import { createWorkspaceConversationFork } from "./workspace-conversation-fork";
import { createWorkspaceGoals } from "./workspace-goal";
import { createWorkspaceTurnIntake } from "./workspace-turn-intake";
import { createWorkspaceChatManagement } from "./workspace-chat-management";
import { createWorkspacePersonChatTurns } from "./workspace-person-chat-turns";
import { createWorkspaceExplicitTask } from "./workspace-explicit-task";
import { createWorkspaceActivity } from "./workspace-activity";
import type { TurnRow } from "./workspace-chat-rows";
import { createWorkspacePersonChats } from "./workspace-person-chats";
import { createWorkspaceEvents } from "./workspace-do-events";
import { SqlAccountabilityAdapter } from "./accountability-adapter";
import { SqlComplianceAdapter } from "./adapters";
import { StagedChanges } from "./staged-change-store";
import { type TediGuestService } from "./tedi";
import {
	type GuestBrowserViewer,
	type GuestTurnScope,
} from "@tedix/api-contract/schemas/tedi-guest-turn";
import { SqlMemoryAdapter } from "./memory-adapter";
import { type WorkspaceImageAttachment } from "./attachments";
import { SqlActivityRecords } from "./activity-records";
import type { TurnRequest, WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WaitingApproval, WireControlFrame } from "./wire-control-frames";
import { createWorkspaceChatRead } from "./workspace-chat-read";
import { createWorkspaceChatImports } from "./workspace-chat-imports";
import { createNextMessageSuggester } from "./workspace-next-message";
import { createWorkspaceSocket } from "./workspace-socket";
import { createWorkspaceTurnPolicy } from "./workspace-turn-policy";
import { createWorkspaceTurnServices } from "./workspace-do-turns";
import { createFollowFile } from "./workspace-follow-file";
import { createViewAppSlug } from "./workspace-view-app";
import { createWorkspaceAlarmDeadlines } from "./workspace-pi-alarm";
import {
	canReadPrivateMemoryChat,
	privateMemoryViewer,
} from "./workspace-private-memory";
const KEEPALIVE_MS = 60_000;

export type WorkspaceServices = ReturnType<typeof wireWorkspaceDo>;

/**
 * Connects the object's services. Callbacks to later services are deferred
 * until use. The object wakes after the class holds all its services.
 */
export function wireWorkspaceDo(
	ctx: DurableObjectState,
	env: WorkspaceEnv,
	host: WorkspaceDoHost,
) {
	const store = initializeWorkspaceStorage(ctx.storage);
	const memory = new SqlMemoryAdapter(store);
	const memoryCuration = createWorkspaceMemoryCuration(
		memory,
		env,
		onlyOpenableBy,
	);
	const activityRecords = new SqlActivityRecords(store);
	const running = new Map<string, AbortController>();
	const deciding = new Map<string, Promise<void>>();
	const turnPolicies = new Map<string, TurnPolicy>();
	const stagedReceipts = new Map<string, Map<string, string>>();
	const codeRuns = new Map<string, WorkspaceCodeRun>();
	const viewsShown = new Map<string, number>();
	const toolImagesShown = new Map<string, number>();
	const waiters = new Map<string, Array<() => void>>();
	const viewAppSlug = createViewAppSlug(env);

	const alarmDeadlines = createWorkspaceAlarmDeadlines(
		ctx,
		env,
		(conversationId) => alarm.endUnreadableTurn(conversationId),
	);
	const { scheduleAlarm } = alarmDeadlines;

	function diagnostics(more?: () => Partial<WorkspaceLogFields>) {
		const objectId = ctx.id.toString();
		try {
			const turns: Record<string, number> = {};
			for (const row of store.exec<{ status: string; total: number }>(
				"SELECT status, COUNT(*) AS total FROM turns GROUP BY status",
			))
				turns[row.status] = row.total;
			return {
				objectId,
				workspaceId: store.get<WorkspaceScope>("activity-scope")?.workspaceId,
				sockets: ctx.getWebSockets().length,
				turns,
				...more?.(),
			};
		} catch {
			// A line about a failure must not fail on the same storage.
			return { objectId };
		}
	}

	function runningTurnIn(conversationId: string): TurnRow | undefined {
		return store.exec<TurnRow>(
			"SELECT * FROM turns WHERE conversation_id = ? AND status = 'running' LIMIT 1",
			conversationId,
		)[0];
	}

	const { events, afterPushes } = createWorkspaceEvents({
		ctx,
		store,
		diagnostics,
		scheduleAlarm,
		recordConversationActivity: (event) =>
			activity.recordConversationActivity(event),
		push: (events) => socket.push(events),
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
		announceChatStates: (userIds) => conversations.announceChatStates(userIds),
		flushActivity: () => activity.flushActivity(),
		followChatPart: (event) => chatParts.follow(event),
	});
	const chatParts = createWorkspaceChatParts({
		store,
		events,
		turn: host.turn,
		handOffTarget,
		sendTurn: host.sendTurn,
	});
	const productSha = env.GIT_SHA;
	const ledger = new SqlAccountabilityAdapter(
		store,
		productSha && !/^(unknown|configured-via-private-overlay)$/.test(productSha)
			? { productSha }
			: {},
	);
	const compliance = new SqlComplianceAdapter(store, {
		writesNeedApproval: true,
	});
	const staged = new StagedChanges(store);
	const followFile = createFollowFile(events, running);
	const followDocumentSave = createDocumentSuggestionFollow({
		staged,
		events,
		card: (approvalId) =>
			store.exec<{ turn_id: string; step_id: string }>(
				"SELECT turn_id, step_id FROM approvals WHERE approval_id = ?",
				approvalId,
			)[0],
		close: (scope, approvalId, by) =>
			approvals.decideApprovals(scope, {
				approvalIds: [approvalId],
				decision: "approve",
				by,
			}),
	});

	// Wrappers the modules receive before their target exists; each runs at
	// call time, once the service it forwards to has been built.
	function execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
		explicitModelPick = false,
	) {
		return turnExecution.execute(
			scope,
			turnId,
			conversationId,
			input,
			controller,
			explicitModelPick,
		);
	}
	function control(ws: WebSocket, frame: WireControlFrame) {
		return socket.control(ws, frame);
	}
	function forgetBrowserView(conversationId: string, turnId: string) {
		return socket.forgetBrowserView(conversationId, turnId);
	}
	function browserSocketSession(
		ws: WebSocket,
		senderId: string,
		conversationId: string,
	) {
		return socket.browserSocketSession(ws, senderId, conversationId);
	}
	function browserViewer(
		scope: WorkspaceScope,
		senderId: string,
		turnId: string,
		conversationId: string,
		approvalRequestId?: string,
	): GuestBrowserViewer {
		return socket.browserViewer(
			scope,
			senderId,
			turnId,
			conversationId,
			approvalRequestId,
		);
	}
	function documentSaved(
		scope: WorkspaceScope,
		save: { outputId: string; by: string; revision: number },
	) {
		const read = (revision: number) =>
			dataPorts
				.tenantDataPort(scope, "user")
				.readStagedOutputBase(save.outputId, revision);
		trackWorkspaceWaitUntil(
			ctx,
			withWorkspaceCoreStore(env, ctx, () =>
				followDocumentSave(scope, {
					outputId: save.outputId,
					by: save.by,
					contents: async () => ({
						before: await read(save.revision - 1),
						after: await read(save.revision),
						latest:
							(
								await dataPorts
									.tenantDataPort(scope, "user")
									.getOutput(save.outputId)
							)?.content ?? null,
					}),
				}),
			),
		);
	}
	function waitingApprovals(): WaitingApproval[] {
		return turnPlanning.waitingApprovals();
	}
	function localChatModels(scope: WorkspaceScope, userId: string) {
		return turnModels.localChatModels(scope, userId);
	}
	function turnPolicy(scope: WorkspaceScope, turnId: string) {
		return policy.turnPolicy(scope, turnId);
	}
	function mayHandOff(turnId: string): boolean {
		return policy.mayHandOff(turnId);
	}
	function handOffTarget(
		scope: WorkspaceScope,
		senderId: string,
		fromTediId: string | null,
		tedi: string,
	): Promise<Omit<HandOff, "note">> {
		return policy.handOffTarget(scope, senderId, fromTediId, tedi);
	}
	function guestTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{ scope: GuestTurnScope; service: TediGuestService } | null> {
		return policy.guestTurn(scope, turnId);
	}
	function onlyOpenableBy(scope: WorkspaceScope, userId: string) {
		return policy.onlyOpenableBy(scope, userId);
	}
	function sendCommandRules(ws: WebSocket, userId: string) {
		return policy.sendCommandRules(ws, userId);
	}

	const dataPorts = createWorkspaceDataPorts({
		env,
		store,
		events,
		staged,
		db: () => host.db,
		turn: host.turn,
		accountService: () => host.accountService(),
		excludedWorkspaceWorkProject: (input) =>
			host.excludedWorkspaceWorkProject(input),
		publishAppDraft: (input) => host.publishAppDraft(input),
		discardAppDraft: (input) => host.discardAppDraft(input),
		listAppOperations: (input) => host.listAppOperations(input),
		runAppOperation: (input) => host.runAppOperation(input),
		initializeOutputs: (scope) => outputAdmin.initializeOutputs(scope),
		commitOutput: (scope, outputId, write) =>
			projection.commitOutput(scope, outputId, write),
		writeOutputs: (write) => projection.writeOutputs(write),
	});
	const conversations = createWorkspaceConversations({
		env,
		ctx,
		store,
		events,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		runningTurnIn,
		titleModelFor: (plan) => host.titleModelFor(plan),
		onlyOpenableBy,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: (notify) => personChats.flushPersonChatsSoon(notify),
		afterPushes,
	});
	const workspace = {
		env,
		ctx,
		store,
		bindScope: host.bindScope.bind(host),
	};
	const conversationHistory = createWorkspaceConversationHistory({
		...workspace,
		events,
		running,
		deciding,
		assertConversationWritable: conversations.assertConversationWritable,
		announceConversation: conversations.announceConversation,
		conversationTediId: conversations.conversationTediId,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
	});
	const chatImports = createWorkspaceChatImports({
		...workspace,
		events,
		onlyOpenableBy,
		hasConversation: conversations.hasConversation,
		announceConversation: conversations.announceConversation,
		conversationTediId: conversations.conversationTediId,
		dataPort: dataPorts.dataPort,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
	});
	const saveChatRead = createWorkspaceChatRead({
		...workspace,
		events,
		conversations,
		onlyOpenableBy,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
	});
	const chatSchedules = createWorkspaceChatSchedules({
		env,
		ctx,
		store,
		events,
		keepaliveMs: KEEPALIVE_MS,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		runningTurnIn,
		conversationRow: conversations.conversationRow,
		conversationTediId: conversations.conversationTediId,
		scheduleAlarm,
		sendTurn: host.sendTurn,
	});
	/** Whether the person can still open the workspace and use this tedi. */
	async function mayAnswerFor(
		scope: WorkspaceScope,
		actorId: string,
		tediId: string | null,
	) {
		const session = {
			scope,
			actorId,
			actorKind: "user" as const,
			scopes: null,
		};
		const access = await workspaceSessionAccess(env, session, true);
		if (access === "unknown")
			throw new Error("Workspace access could not be checked");
		if (access !== "allowed") return false;
		await assertWorkspaceGuestTedi(env, session, tediId ?? undefined);
		return true;
	}
	const runReports = createWorkspaceRunReports({
		ctx,
		store,
		events,
		running,
		bindScope: host.bindScope.bind(host),
		diagnostics,
		turn: host.turn,
		runningTurnIn,
		ensureConversation: conversations.ensureConversation,
		hasConversation: conversations.hasConversation,
		assertConversationWritable: conversations.assertConversationWritable,
		machineService: () => host.machineService(),
		onlyOpenableBy,
		canReportCommand: mayAnswerFor,
		scheduleAlarm,
		sendTurn: host.sendTurn,
		execute,
		configuredModels: () => host.configuredModels(),
		personChatModelRef: () => host.personChatModelRef(),
	});
	const tediApprovalAnswers = createTediApprovalAnswers({
		...workspace,
		events,
		diagnostics,
		turn: host.turn,
		runningTurnIn,
		hasConversation: conversations.hasConversation,
		conversationRow: conversations.conversationRow,
		mayAnswerFor,
		guestTurn,
		presentBrowser: (...args) => socket.presentBrowser(...args),
		scheduleAlarm,
		sendTurn: host.sendTurn,
	});
	const investigationOffers = createInvestigationOffers({
		store,
		events,
		turn: host.turn,
		runningTurnIn,
		hasConversation: conversations.hasConversation,
		onlyOpenableBy,
		canInvestigate: runReports.canInvestigate,
		turnPolicy,
		machineService: () => host.machineService(),
		sendTurn: host.sendTurn,
	});
	const conversationWork = createWorkspaceConversationWork({
		...workspace,
		events,
		turn: host.turn,
		runningTurnIn,
		conversationRow: conversations.conversationRow,
		hasConversation: conversations.hasConversation,
		onlyOpenableBy,
		tenantDataPort: dataPorts.tenantDataPort,
		scheduleAlarm,
		subscribeConversationToWork: (link) =>
			host.subscribeConversationToWork(link),
		sendTurn: host.sendTurn,
	});
	const {
		projection,
		outputQuery,
		outputAdmin,
		workspaceSkillCollaboration,
		transfers,
	} = createWorkspaceOutputServices({
		...workspace,
		scheduleAlarm,
		projectOutput: host.projectOutput.bind(host),
		db: host.db,
		staged,
		browserSocketSession,
		turn: host.turn,
		tenantDataPort: dataPorts.tenantDataPort,
		diagnostics,
		control,
		documentSaved,
		keepaliveMs: KEEPALIVE_MS,
		flushActivity: () => activity.flushActivity(),
		events,
		activityRecords,
		recordConversationActivity: (event) =>
			activity.recordConversationActivity(event),
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		importRowsSync: host.importRowsSync.bind(host),
	});
	const activity = createWorkspaceActivity({
		...workspace,
		activityRecords,
		scheduleAlarm,
		pushActivity: host.pushActivity.bind(host),
		ledger,
		projectAction: host.projectAction.bind(host),
		projectEvent: host.projectEvent.bind(host),
		projectUsage: host.projectUsage.bind(host),
		turn: host.turn,
		queuedMessage: (id) => queue.queuedMessage(id),
		keepaliveMs: KEEPALIVE_MS,
		flushPersonChats: () => personChats.flushPersonChats(),
	});
	const personChats = createWorkspacePersonChats({
		...workspace,
		serializeActivity: activity.serializeActivity,
		conversationTediId: conversations.conversationTediId,
	});
	const chatManagement = createWorkspaceChatManagement({
		env,
		bindScope: host.bindScope.bind(host),
		store,
		conversations,
		cancelTurn: (...args) => host.cancelTurn(...args),
		activity,
		personChats,
	});
	const goals = createWorkspaceGoals({
		ctx,
		env,
		store,
		events,
		runningTurnIn,
		sendTurn: host.sendTurn,
	});
	const forks = createWorkspaceConversationFork({
		store,
		ctx,
		events,
		conversations,
		markPersonChats: (userIds) => personChats.markPersonChats(userIds),
		flushPersonChatsSoon: () => personChats.flushPersonChatsSoon(),
	});
	const queue = createWorkspaceMessageQueue({
		store,
		events,
		ctx,
		bindScope: host.bindScope.bind(host),
		turn: host.turn,
		runningTurnIn,
		sendTurn: host.sendTurn,
		diagnostics,
		env,
		scheduleAlarm,
	});

	const moves = createWorkspaceConversationMove({
		...workspace,
		running,
		deciding,
		db: host.db,
		diagnostics,
		transferOutput: host.transferOutput.bind(host),
		removeConversation: conversations.removeConversation,
		personChats,
		announceConversation: conversations.announceConversation,
		events,
		conversationTediId: conversations.conversationTediId,
		hasWorkingPart: chatParts.hasWorkingPart,
	});

	const { approvals, stagedCalls, bindingCalls, journal } =
		createWorkspaceToolServices({
			...workspace,
			deciding,
			learnDecidedTurn: (...args) => turnPlanning.learnDecidedTurn(...args),
			staged,
			queue,
			runningTurnIn,
			stagedReceipts,
			tenantDataPort: dataPorts.tenantDataPort,
			dataPort: dataPorts.dataPort,
			turn: host.turn,
			codeRuns,
			events,
			machineService: () => host.machineService(),
			running,
			followFile,
			subscribeCommand: runReports.subscribeCommand,
			subscribeContinuation: runReports.subscribeContinuation,
			awaitTediApproval: tediApprovalAnswers.awaitAnswer,
			combineBackgroundResults: runReports.combineBackgroundResults,
			blockInvestigation: investigationOffers.blockInvestigation,
			memory,
			workspaceFileAction: (input) => host.workspaceFileAction(input),
			workspaceWorkAction: (input) => host.workspaceWorkAction(input),
			workspaceChatAction: (input) => host.workspaceChatAction(input),
			saveWorkspaceImage: (input) => host.saveWorkspaceImage(input),
			generateWorkspaceImage: (input) => host.generateWorkspaceImage(input),
			linkConversationWork: conversationWork.linkConversationWork,
			followWork: conversationWork.followWork,
			unfollowWork: conversationWork.unfollowWork,
			workCommentWatch: conversationWork.commentWatch,
			turnConnections: dataPorts.turnConnections,
			accountService: () => host.accountService(),
			onlyOpenableBy,
			connectionSetup: (input) => host.connectionSetup(input),
			personService: () => host.personService(),
			usageService: () => host.usageService(),
			settingsService: () => host.settingsService(),
			teamService: () => host.teamService(),
			guestTurn,
			browserViewer,
			mayHandOff,
			handOffTarget,
			startChatPart: chatParts.start,
			chatDestinationService: () => host.chatDestinationService(),
			workspaceManagementService: () => host.workspaceManagementService(),
			scheduleAlarm,
			chatManagement,
			messagePins: () => socket.messagePins,
			pinConversation: conversations.pinConversation,
			conversationRow: conversations.conversationRow,
			compliance,
			ledger,
			activity,
			webFetch: () => host.webFetch(),
			viewsShown,
			toolImagesShown,
			viewAppSlug,
			turnPolicy,
			diagnostics,
			knownAppDraft: dataPorts.knownAppDraft,
			describeAppDraft: dataPorts.describeAppDraft,
			keepaliveMs: KEEPALIVE_MS,
		});
	const turnReads = createWorkspaceTurnReads({
		...workspace,
		events,
		queue,
		conversations,
		waiters,
		turn: host.turn,
		sendTurn: host.sendTurn,
		listConversationTurnIds: host.listConversationTurnIds.bind(host),
	});
	const socket = createWorkspaceSocket({
		diagnostics,
		regenerateTitle: conversations.regenerateTitle,
		renameConversation: host.renameConversation.bind(host),
		pinConversation: conversations.pinConversation,
		setConversationState: conversations.setConversationState,
		archiveConversation: host.archiveConversation.bind(host),
		deleteConversation: host.deleteConversation.bind(host),
		activity,
		personChats,
		env,
		ctx,
		bindScope: host.bindScope.bind(host),
		store,
		sendTurn: host.sendTurn,
		awaitTurn: host.awaitTurn.bind(host),
		readChangeRecords: host.readChangeRecords.bind(host),
		readEvents: host.readEvents.bind(host),
		conversationRecipientTurn: conversations.conversationRecipientTurn,
		conversationTurnSentBy: conversations.conversationTurnSentBy,
		guestTurn,
		conversationModel: conversations.conversationModel,
		approvals,
		decideApprovals: host.decideApprovals.bind(host),
		sendCommandRules,
		trackWork: conversationWork.trackWork,
		linkedWorkRecipient: conversationWork.linkedWorkRecipient,
		selectInvestigationOffer: investigationOffers.selectInvestigationOffer,
		reconcileConversationWork: conversationWork.reconcileConversationWork,
		cancelTurn: host.cancelTurn.bind(host),
		forkChat: forks.forkConversation,
		queue,
		runningTurnIn,
		scheduleAlarm,
		projection,
		events,
		visibleChatEvents: async (session, events) =>
			(await conversationWork.visibleWorkEvents(session, events)).filter(
				(event) =>
					canReadPrivateMemoryChat(
						store,
						event.conversationId,
						privateMemoryViewer(session),
					),
			),
		withTurnAuthors: turnReads.withTurnAuthors,
		setApprovalMode: host.setApprovalMode.bind(host),
		approvalDefaults: (...args) => policy.approvalDefaults(...args),
		localChatModels,
		refreshModelCatalog: (organizationId) =>
			host.refreshModelCatalog(organizationId),
		listConversations: conversations.listConversations,
		rewindConversation: conversationHistory.rewindConversation,
		forkConversation: conversationHistory.forkConversation,
		waitingApprovals,
		configuredModels: () => host.configuredModels(),
		onlyOpenableBy,
		deciding,
		turn: host.turn,
	});
	const policy = createWorkspaceTurnPolicy({
		env,
		turnPolicies,
		store,
		control,
		ctx,
		bindScope: host.bindScope.bind(host),
		conversationRow: conversations.conversationRow,
		runningTurnIn,
		turn: host.turn,
		events,
		diagnostics,
		sendTurn: host.sendTurn,
	});
	const { turnModels, turnRecords, turnPlanning, turnExecution } =
		createWorkspaceTurnServices({
			store,
			events,
			running,
			diagnostics,
			ctx,
			goals,
			turn: host.turn,
			env,
			memoryCuration,
			modelFor: (plan) => host.modelFor(plan),
			chatSchedules: {
				pauseAfterFailure: (turnId, error) =>
					chatSchedules.pauseAfterFailure(turnId, error),
			},
			policy,
			configuredModels: () => host.configuredModels(),
			backgroundModelRoute: (organizationId) =>
				host.backgroundModelRoute(organizationId),
			backgroundModel: (plan, route) => host.backgroundModel(plan, route),
			runnerTurnPort: (plan) => host.runnerTurnPort(plan),
			approvals,
			showOpenAppDrafts: dataPorts.showOpenAppDrafts,
			nameConversation: conversations.nameConversation,
			suggestNextMessage: createNextMessageSuggester({
				env,
				ctx,
				store,
				titleModelFor: (plan) => host.titleModelFor(plan),
			}),
			queueRunReportRetry: runReports.queueRunReportRetry,
			reconcileConversationWork: conversationWork.reconcileConversationWork,
			readCommandFile: runReports.readCommandFile,
			canInvestigate: runReports.canInvestigate,
			findInvestigationFiles: investigationOffers.findInvestigationFiles,
			forgetBrowserView,
			stagedReceipts,
			codeRuns,
			forgetTurnConnections: dataPorts.forgetTurnConnections,
			viewsShown,
			toolImagesShown,
			turnPolicies,
			waiters,
			queue,
			runningTurnIn,
			hasPendingWorkReports: conversationWork.hasPendingWorkReports,
			scheduleAlarm,
			coverPiTurn: alarmDeadlines.coverPiTurn,
			dataPort: dataPorts.dataPort,
			staged,
			memory,
		});
	const explicitTask = createWorkspaceExplicitTask({
		...workspace,
		events,
		conversations,
		turn: host.turn,
		workspace: (scope) => dataPorts.dataPort(scope, "user").workspace(),
		policy: policy.explicitRunPolicy,
		link: conversationWork.linkConversationWork,
		machineService: () => host.machineService(),
	});
	const turnIntake = createWorkspaceTurnIntake({
		...workspace,
		events,
		queue,
		chatSchedules,
		conversations,
		goals,
		cancelTurn: (scope, turnId) => host.cancelTurn(scope, turnId),
		dispatchTask: explicitTask.dispatchTask,
		running,
		turn: host.turn,
		runningTurnIn,
		defaultAnswerer: policy.defaultAnswerer,
		privateTo: policy.privateTo,
		refreshModelCatalog: (organizationId) =>
			host.refreshModelCatalog(organizationId),
		configuredModels: () => host.configuredModels(),
		personChatModelRef: () => host.personChatModelRef(),
		ownChatDefaultRef: turnModels.organizationOwnDefaultRef,
		creditsOff: turnModels.creditsOff,
		localChatModels: turnModels.localChatModels,
		dataPort: dataPorts.dataPort,
		continuationPrompt: turnPlanning.continuationPrompt,
		scheduleAlarm,
		execute: turnExecution.execute,
	});
	const personChatTurns = createWorkspacePersonChatTurns({
		...workspace,
		events,
		conversations,
		turn: host.turn,
		runningTurnIn,
		conversationRedirect: moves.conversationRedirect,
		sendTurn: host.sendTurn,
	});
	const alarm = createWorkspaceAlarm({
		...workspace,
		stopRunnerCall: turnModels.stopRunnerCall,
		goals,
		events,
		running,
		codeRuns,
		turnPolicies,
		waiters,
		activity,
		activityRecords,
		chatSchedules,
		conversationWork,
		ledger,
		projection,
		queue,
		runReports,
		tediApprovalAnswers,
		transfers,
		staged,
		keepaliveMs: KEEPALIVE_MS,
		diagnostics,
		forgetBrowserView,
		forgetTurnConnections: dataPorts.forgetTurnConnections,
		resumeInterruptedPiTurn: turnExecution.resumeInterruptedPiTurn,
		runningTurnIn,
		showOpenAppDrafts: dataPorts.showOpenAppDrafts,
		scheduleAlarm,
		turn: host.turn,
	});

	return {
		store,
		memory,
		activityRecords,
		events,
		ledger,
		compliance,
		staged,
		dataPorts,
		conversations,
		chatImports,
		saveChatRead,
		chatSchedules,
		runReports,
		conversationWork,
		projection,
		activity,
		personChats,
		outputQuery,
		outputAdmin,
		workspaceSkillCollaboration,
		transfers,
		queue,
		forks,
		moves,
		approvals,
		stagedCalls,
		journal,
		bindingCalls,
		socket,
		policy,
		turnReads,
		turnExecution,
		turnModels,
		turnRecords,
		turnPlanning,
		turnIntake,
		explicitTask,
		personChatTurns,
		chatManagement,
		alarmDeadlines,
		alarm,
		running,
		deciding,
		codeRuns,
		viewsShown,
		toolImagesShown,
		stagedReceipts,
		turnPolicies,
		waiters,
		diagnostics,
		runningTurnIn,
		scheduleAlarm,
	};
}
