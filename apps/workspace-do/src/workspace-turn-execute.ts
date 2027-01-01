import { scheduledRunChanges } from "./chat-schedules";
import { turnApprovals } from "./workspace-turn-learning";
import { CHAT_WITHOUT_MEMORY, chatWithoutMemory } from "./chat-without-memory";
import { isOwnComputerModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { MEMORY_POLICY_DEFAULTS } from "@tedix/api-contract/schemas/memory-policy";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { WorkspaceImageAttachment } from "./attachments";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceDoHost } from "./workspace-do-host";
import type { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import { runChatControl } from "./workspace-chat-controls";
import type { WorkspaceGoals } from "./workspace-goal";
import {
	type TurnRequest,
	type WorkspaceEnv,
	type WorkspaceScope,
} from "./env";
import {
	piApprovalKey,
	workspacePiFacet,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";
import {
	deletePiCheckpoint,
	piCheckpointKey,
	readPiCheckpoint,
	writePiCheckpoint,
} from "./workspace-pi-checkpoint";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { ModelPort } from "./model";
import { usesMemberRunnerForWorkspaceTurn } from "./model-catalog";
import { priceTurn } from "./pricing";
import {
	isRunReportOverload,
	suggestedRunLesson,
	withRunLessonInstruction,
} from "./run-report";
import type { createWorkspaceMemoryCuration } from "./workspace-memory-curation";
import {
	parseMemoryRequest,
	readWorkspaceMemoryPolicy,
} from "./workspace-memory-policy";
import { unsavableTextError } from "./call-failure";
import type { WorkspaceSandbox, WorkspaceStorage } from "./runtime";
import {
	assertWorkspaceGuestTedi,
	WorkspaceGuestTediDeniedError,
	offersAgentTestChat,
	workspaceSessionAccess,
} from "./session-access";
import { STEP_LIMIT_NOTICE, toTurnUsage, type TurnResult } from "./turn-result";
import {
	turnFailure,
	turnFailureReason,
	type TurnRetryFailure,
} from "./turn-failure";
import type { createWorkspaceApprovals } from "./workspace-approvals";
import type {
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { TurnPlan } from "./workspace-plan-types";
import { isAgentBrowserTurn } from "./workspace-turn-input";
import type { createWorkspaceTurnModels } from "./workspace-turn-models";
import { GuestProfileError } from "./workspace-guest-profile";
import {
	type createWorkspaceTurnRecords,
	replyStartKey,
} from "./workspace-turn-records";
import {
	chooseFileSearch,
	chooseInvestigationFile,
	type InvestigationRead,
	investigationUsage,
	packageConfigPaths,
} from "./workspace-investigation";

interface PiCheckpoint {
	plan: TurnPlan;
	input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] };
	onRunner: boolean;
	reportIncludesRead: boolean;
	selectionUsage?: TurnResult["usage"];
}

interface WorkspaceTurnExecutionHost {
	readonly store: Pick<
		WorkspaceStorage,
		"get" | "delete" | "exec" | "put" | "run"
	>;
	readonly events: Pick<
		SqlEventLedger,
		"ofTurn" | "append" | "latestSeq" | "tediApprovalIds"
	>;
	readonly chatSchedules: Pick<
		ReturnType<typeof createWorkspaceChatSchedules>,
		"pauseAfterFailure"
	>;
	readonly running: Pick<
		Map<string, AbortController>,
		"set" | "delete" | "has"
	>;
	readonly diagnostics: (
		more?: () => Partial<WorkspaceLogFields>,
	) => Partial<WorkspaceLogFields>;
	readonly ctx: DurableObjectState;
	readonly goals: WorkspaceGoals;
	readonly turn: (turnId: string) => TurnRow | undefined;
	readonly env: WorkspaceEnv;
	readonly models: Pick<
		ReturnType<typeof createWorkspaceTurnModels>,
		"creditsOff" | "runnerModelFor"
	>;
	readonly records: ReturnType<typeof createWorkspaceTurnRecords>;
	readonly memoryCuration: ReturnType<typeof createWorkspaceMemoryCuration>;
	readonly modelFor: (plan: TurnPlan) => ModelPort;
	readonly plan: (
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
	) => Promise<TurnPlan>;
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"waitForStagedApproval"
	>;
	readonly showOpenAppDrafts: (conversationId: string, turnId: string) => void;
	readonly nameConversation: (plan: TurnPlan, reply: string) => Promise<void>;
	readonly suggestNextMessage: (
		scope: WorkspaceScope,
		plan: TurnPlan,
		userId: string,
	) => Promise<void>;
	readonly learnFromTurn: (
		scope: WorkspaceScope,
		turnId: string,
		reply: { text: string; model?: string },
	) => Promise<void>;
	readonly queueRunReportRetry: (turn: TurnRow) => Promise<boolean>;
	readonly reconcileConversationWork: (
		scope: WorkspaceScope,
		conversationId: string,
		workItemId: string,
	) => Promise<void>;
	readonly readCommandFile: (
		scope: WorkspaceScope,
		conversationId: string,
		input: TurnRequest,
		signal: AbortSignal,
	) => Promise<InvestigationRead>;
	readonly canInvestigate: (
		scope: WorkspaceScope,
		conversationId: string,
		input: TurnRequest,
		onRefusal?: (reason: "denied" | "missing" | "unknown") => void,
	) => Promise<boolean>;
	readonly findInvestigationFiles: (
		scope: WorkspaceScope,
		conversationId: string,
		input: TurnRequest,
		search: { pattern: string; pathPrefix?: string },
		signal: AbortSignal,
	) => Promise<{ stop: string } | { paths: string[] }>;
	readonly forgetBrowserView: (conversationId: string, turnId: string) => void;
	readonly stagedReceipts: Pick<Map<string, Map<string, string>>, "delete">;
	readonly codeRuns: Pick<Map<string, WorkspaceCodeRun>, "delete">;
	readonly forgetTurnConnections: (turnId: string) => void;
	readonly viewsShown: Pick<Map<string, number>, "delete">;
	readonly toolImagesShown: Pick<Map<string, number>, "delete">;
	readonly turnPolicies: Pick<Map<string, TurnPolicy>, "delete">;
	readonly waiters: Pick<Map<string, Array<() => void>>, "get" | "delete">;
	readonly startHandOff: (
		scope: WorkspaceScope,
		conversationId: string,
		turnId: string,
		input: TurnRequest,
		handOff: HandOff,
	) => Promise<void>;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"startQueuedMessage" | "continueAfterDecisions"
	>;
	readonly runningTurnIn: (conversationId: string) => TurnRow | undefined;
	readonly hasPendingWorkReports: (conversationId?: string) => boolean;
	readonly scheduleAlarm: (due: number) => Promise<void>;
	readonly coverPiTurn: (conversationId: string) => Promise<number>;
}

export class WorkspaceResumeAccessUnavailableError extends Error {
	readonly code = "workspace_resume_access_unavailable";

	constructor() {
		super(
			"Chat could not resume because workspace access could not be verified.",
		);
	}
}

export function createWorkspaceTurnExecution(host: WorkspaceTurnExecutionHost) {
	const { creditsOff, runnerModelFor } = host.models;
	const { emitLoopEvent, saveProgress, persist } = host.records;
	const resumeChecks = new Map<string, Promise<void>>();

	async function verifyResume(scope: WorkspaceScope, input: TurnRequest) {
		if (isAgentBrowserTurn(input.actorKind, input.actorId)) {
			// An agent session has no workspace role. Its chat may go on while the
			// organization still offers this workspace for agent test chats.
			const offered = await offersAgentTestChat(host.env, scope).catch(
				(error: unknown) => {
					workspaceLog.warn("Test chat access check failed", {
						event: "workspace.access_check_failed",
						workspaceId: scope.workspaceId,
						error,
					});
					throw new WorkspaceResumeAccessUnavailableError();
				},
			);
			if (!offered)
				throw Object.assign(
					new Error(
						"Chat could not resume because workspace access was denied.",
					),
					{ code: "FORBIDDEN" },
				);
			return;
		}
		// A scheduled task runs as the workspace service for the person who set it.
		const session = {
			scope,
			actorId: input.scheduledTask?.personId ?? input.actorId,
			actorKind: input.scheduledTask ? "user" : input.actorKind,
			scopes: null,
		};
		const access = await workspaceSessionAccess(host.env, session, true);
		if (access === "denied")
			throw Object.assign(
				new Error("Chat could not resume because workspace access was denied."),
				{ code: "FORBIDDEN" },
			);
		if (access === "unknown") throw new WorkspaceResumeAccessUnavailableError();
		try {
			await assertWorkspaceGuestTedi(host.env, session, input.tediId);
		} catch (error) {
			if (error instanceof WorkspaceGuestTediDeniedError) throw error;
			workspaceLog.warn("Workspace guest tedi access check failed", {
				event: "workspace.guest_tedi_access_check_failed",
				workspaceId: scope.workspaceId,
				error,
			});
			throw new WorkspaceResumeAccessUnavailableError();
		}
	}

	function piCheckpoint(turnId: string) {
		return readPiCheckpoint<PiCheckpoint>(
			host.ctx.storage,
			piCheckpointKey(turnId),
		);
	}

	/**
	 * Calls within one resume share its check. Once a turn has parked for
	 * approval, or while nothing here runs it, every call checks again.
	 */
	function checkPiAccess(turnId: string) {
		if (
			host.running.has(turnId) &&
			host.store.get(piApprovalKey(turnId)) === undefined
		)
			return resumeChecks.get(turnId);
		const prior = piCheckpoint(turnId);
		return prior && verifyResume(prior.plan.scope, prior.input);
	}

	function resumeInterruptedPiTurn(scope: WorkspaceScope, row: TurnRow) {
		const checkpoint = piCheckpoint(row.turn_id);
		if (!checkpoint) return false;
		if (
			host.running.has(row.turn_id) ||
			host.store.get<PiApprovalRegistration>(piApprovalKey(row.turn_id))
				?.pending
		)
			return true;
		const controller = new AbortController();
		host.running.set(row.turn_id, controller);
		const check = verifyResume(scope, checkpoint.input);
		// `execute` awaits it and reports the failure.
		check.catch(() => {});
		resumeChecks.set(row.turn_id, check);
		host.ctx.waitUntil(
			execute(
				scope,
				row.turn_id,
				row.conversation_id,
				checkpoint.input,
				controller,
				false,
				checkpoint,
			),
		);
		return true;
	}

	async function execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
		explicitModelPick: boolean,
		recoveredPi?: PiCheckpoint,
	) {
		return withWorkspaceCoreStore(
			host.env,
			host.ctx,
			async () => {
				const startedAt = Date.now();
				let plannedAt: number | undefined;
				let modelCalledAt: number | undefined;
				let answered = false;
				let keepPi = false;
				let handOff: HandOff | undefined;
				let stage = "prepare";
				const report = Boolean(input.runReport || input.commandReport);
				async function continueConversation(handed = false) {
					const next =
						handed ||
						(!controller.signal.aborted &&
							(await host.queue.startQueuedMessage(scope, conversationId)));
					if (answered && !next)
						await host.queue
							.continueAfterDecisions(scope, conversationId)
							.catch((error: unknown) =>
								workspaceLog.warn(
									"Decisions made during a turn were not answered",
									{
										event: "workspace.decisions_unanswered",
										error,
										...host.diagnostics(),
									},
								),
							);
					if (!next && !controller.signal.aborted)
						await host.goals
							.proceed(scope, conversationId)
							.catch((error: unknown) =>
								workspaceLog.warn("A goal could not continue", {
									event: "workspace.goal_not_continued",
									error,
									...host.diagnostics(),
								}),
							);
				}
				try {
					if (recoveredPi) await resumeChecks.get(turnId);
					else if (input.checkoutContinuation) await verifyResume(scope, input);
					controller.signal.throwIfAborted();
					const stillRunning = () =>
						!controller.signal.aborted &&
						host.turn(turnId)?.status === "running";
					const memoryRequest =
						input.actorKind === "user" &&
						!input.denialAcknowledgment &&
						!report &&
						!input.fromAppId &&
						!input.scheduledTask &&
						!input.handedFrom
							? parseMemoryRequest(input.text)
							: undefined;
					if (input.denialAcknowledgment || memoryRequest) {
						stage = memoryRequest ? "memory" : "save_denial";
						const model = memoryRequest
							? "workspace-memory"
							: "workspace-approval";
						const memoryReply = memoryRequest
							? chatWithoutMemory(host.store, conversationId)
								? {
										text: CHAT_WITHOUT_MEMORY,
										memoryReceipt: { status: "no_change" as const },
									}
								: await host.memoryCuration.respond(
										scope,
										input.actorId,
										turnId,
										memoryRequest,
										stillRunning,
										input.tediId,
										input.memberChat,
									)
							: undefined;
						const text = memoryRequest
							? memoryReply?.text
							: typeof input.denialAcknowledgment === "object"
								? input.denialAcknowledgment.reply
								: "Denied. Nothing you denied was run.";
						if (!text || !stillRunning()) return;
						if (memoryRequest) stage = "save_reply";
						const message = {
							role: "assistant",
							content: [{ type: "text", text }],
							api: "openai-completions",
							provider: "tedix",
							model,
							stopReason: "stop",
							timestamp: Date.now(),
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
						} as const;
						saveProgress(conversationId, turnId, {
							messages: [
								...(input.denialAcknowledgment
									? [
											{
												role: "user" as const,
												content: input.text,
												timestamp: Date.now(),
											},
										]
									: []),
								{ ...message, content: [...message.content] },
							],
						});
						persist(conversationId, turnId, {
							text,
							model,
							appended: [],
							usage: null,
							stopReason: "answered",
						});
						host.events.append(conversationId, {
							type: "assistant.done",
							turnId,
							messageId: turnId,
							text,
							model,
							...(memoryReply
								? { memoryReceipt: memoryReply.memoryReceipt }
								: {}),
						});
						host.events.append(conversationId, {
							type: "turn.finished",
							turnId,
							status: "done",
							durationMs: Date.now() - startedAt,
						});
						answered = true;
						return;
					}
					if (input.control) {
						stage = "chat_control";
						const reply = await runChatControl(host, {
							conversationId,
							turnId,
							command: input.control,
							goalClearedAtIntake: input.goalClearedAtIntake,
							signal: controller.signal,
							stillRunning,
							planTurn: async () => {
								const plan = await host.plan(
									scope,
									turnId,
									conversationId,
									input,
								);
								const onRunner =
									isOwnComputerModelId(plan.modelId) ||
									usesMemberRunnerForWorkspaceTurn(
										await creditsOff(scope.organizationId),
										explicitModelPick,
									);
								return {
									plan,
									model: onRunner
										? runnerModelFor(plan, conversationId)
										: host.modelFor(plan),
								};
							},
						});
						if (!reply || !stillRunning()) return;
						const usage = reply.usage
							? {
									...toTurnUsage(reply.usage),
									...(await priceTurn(
										coreQueryDb(host.env),
										host.env,
										reply.model,
										reply.usage,
										new Date().toISOString(),
									)),
								}
							: null;
						persist(conversationId, turnId, {
							text: reply.text ?? "",
							model: reply.model,
							appended: [],
							usage: null,
							stopReason: "answered",
						});
						if (reply.text !== undefined)
							host.events.append(conversationId, {
								type: "assistant.done",
								turnId,
								messageId: turnId,
								text: reply.text,
								model: reply.model,
								...(usage ? { usage } : {}),
							});
						host.events.append(conversationId, {
							type: "turn.finished",
							turnId,
							status: "done",
							durationMs: Date.now() - startedAt,
						});
						answered = true;
						return;
					}
					if (input.commandReport && input.commandFileRead) {
						const result = await host.readCommandFile(
							scope,
							conversationId,
							input,
							controller.signal,
						);
						if (!stillRunning()) return;
						input = {
							...input,
							text: `${input.text}\n\nSaved file read:\n${result.text}`,
						};
					}
					const ownComputer = isOwnComputerModelId(
						recoveredPi?.plan.modelId ?? input.modelId,
					);
					// Read while the plan is prepared; a failed read is answered inside.
					const creditsAreOff =
						recoveredPi || ownComputer
							? false
							: creditsOff(scope.organizationId);
					let plan =
						recoveredPi?.plan ??
						(await host.plan(
							scope,
							turnId,
							conversationId,
							input.runReport?.lessonAttemptId
								? {
										...input,
										text: withRunLessonInstruction(
											input.text,
											// Without the policy, ask for no lesson rather than guess.
											await readWorkspaceMemoryPolicy(
												host.env,
												scope,
												input.tediId,
											).catch(() => ({
												...MEMORY_POLICY_DEFAULTS,
												learnFromRunReports: false,
											})),
										),
									}
								: input,
						));
					plannedAt = Date.now();
					const onRunner =
						recoveredPi?.onRunner ??
						(ownComputer ||
							usesMemberRunnerForWorkspaceTurn(
								await creditsAreOff,
								explicitModelPick,
							));
					const modelFor = (current: TurnPlan) =>
						onRunner
							? runnerModelFor(current, conversationId)
							: host.modelFor(current);
					let selectionUsage = recoveredPi?.selectionUsage;
					let reportIncludesRead = recoveredPi?.reportIncludesRead ?? false;
					const { commandInvestigation, readOnlyInvestigation } = input;
					const investigation = commandInvestigation ?? readOnlyInvestigation;
					const investigationModel = investigation ? modelFor(plan) : undefined;
					if (investigation && investigationModel && !recoveredPi) {
						const allowed = () =>
							host.canInvestigate(scope, conversationId, input);
						let evidence =
							"The investigation stopped because access could not be verified. No file contents are available.";
						let paths = commandInvestigation?.paths ?? [];
						if (readOnlyInvestigation && (await allowed())) {
							const chosen = await chooseFileSearch(
								investigationModel,
								plan.userText,
								controller.signal,
							);
							selectionUsage = chosen.usage;
							if (!stillRunning()) return;
							const found = chosen.search
								? await host.findInvestigationFiles(
										scope,
										conversationId,
										input,
										chosen.search,
										controller.signal,
									)
								: {
										stop: "No file search fits the request. No search ran.",
									};
							if (!stillRunning()) return;
							if ("stop" in found) evidence = found.stop;
							else paths = found.paths;
						}
						const reads: InvestigationRead[] = [];
						const attempted = new Set<string>();
						const limit = commandInvestigation?.multiFile ? 3 : 1;
						while (
							reads.length < limit &&
							(paths.length || reads.some(({ fileResult }) => fileResult))
						) {
							if (!(await allowed())) {
								reads.length = 0;
								break;
							}
							if (!stillRunning()) return;
							const selection = await chooseInvestigationFile(
								investigationModel,
								plan.userText,
								paths,
								controller.signal,
								reads,
							);
							selectionUsage =
								selectionUsage === undefined
									? selection.usage
									: investigationUsage(selectionUsage, selection.usage);
							if (!stillRunning()) return;
							const { path } = selection;
							if (!path || attempted.has(path)) {
								if (!reads.length)
									evidence =
										"No clearly relevant file could be chosen from the discovery. No file read ran.";
								break;
							}
							if (!(await allowed())) {
								reads.length = 0;
								break;
							}
							if (!stillRunning()) return;
							attempted.add(path);
							paths = paths.filter((candidate) => candidate !== path);
							const { machine, folder, workspace } = investigation;
							const read = await host.readCommandFile(
								scope,
								conversationId,
								{
									...input,
									commandFileRead: { machine, folder, workspace, path },
								},
								controller.signal,
							);
							if (!(await allowed())) {
								reads.length = 0;
								break;
							}
							reads.push(read);
							if (!read.canContinue) break;
							if (read.fileResult) {
								for (const config of packageConfigPaths(
									path,
									read.fileResult,
								)) {
									if (paths.length >= 12) break;
									if (!attempted.has(config) && !paths.includes(config))
										paths.push(config);
								}
							}
						}
						if (reads.length && (await allowed())) {
							evidence = reads.map(({ text }) => text).join("\n\n");
							reportIncludesRead = true;
						}
						if (!stillRunning()) return;
						plan = {
							...plan,
							systemPrompt: `${plan.systemPrompt} Give one answer citing each supporting file path and line numbers where available. Explain any conflicting evidence, missing evidence or read failure without inferring unread contents. Also cover any later messages included with the request. Never run a discovered command or script.`,
							userText: `${plan.userText}\n\nInvestigation outcome:\n${evidence}`,
						};
					}
					modelCalledAt = Date.now();
					// Written before the model call, so a reset mid-turn shows its size.
					workspaceLog.info("Workspace turn running", {
						event: "workspace.turn_running",
						historyMessages: plan.history.length,
						imageAttachments: plan.imageAttachments?.length ?? 0,
						...host.diagnostics(() => ({
							historyBytes:
								host.store.exec<{ bytes: number }>(
									"SELECT coalesce(sum(length(message)), 0) AS bytes FROM (SELECT message FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 200)",
									conversationId,
								)[0]?.bytes ?? 0,
						})),
					});
					async function runPi() {
						if (!recoveredPi)
							writePiCheckpoint(host.ctx.storage, piCheckpointKey(turnId), {
								plan,
								input,
								onRunner,
								reportIncludesRead,
								selectionUsage,
							} satisfies PiCheckpoint);
						const wakeBy = await host.coverPiTurn(conversationId);
						controller.signal.throwIfAborted();
						const result = await Promise.resolve(
							workspacePiFacet(host.ctx, conversationId).run(plan, {
								onRunner,
								report,
								restart: !recoveredPi,
								wakeBy,
							}),
						).catch((error: unknown) => {
							keepPi = true;
							throw error;
						});
						if (result.stopReason === "failed")
							throw Object.assign(new Error(result.error), {
								code: result.errorCode,
							});
						return result;
					}
					stage = "pi_turn";
					const result = await runPi();
					if (result.stopReason === "parked") {
						keepPi = true;
						// Also covers a person deciding while the park is committing.
						await host.scheduleAlarm(Date.now());
						for (const wake of host.waiters.get(turnId) ?? []) wake();
						host.waiters.delete(turnId);
						return;
					}
					if (host.turn(turnId)?.status !== "running") return;
					const wait = host.store.get<PiApprovalRegistration>(
						piApprovalKey(turnId),
					);
					if (
						wait?.yieldedReply !== undefined &&
						result.stopReason === "answered"
					) {
						result.text = wait.yieldedReply;
						result.waitForApprovalId = wait.approvalId;
					}
					if (selectionUsage !== undefined)
						result.usage = investigationUsage(selectionUsage, result.usage);
					stage = "price_usage";
					const usage = result.usage
						? {
								...toTurnUsage(result.usage),
								...(await priceTurn(
									coreQueryDb(host.env),
									host.env,
									plan.modelId,
									result.usage,
									new Date().toISOString(),
								)),
							}
						: null;
					stage = "save_reply";
					const investigationRefusal: {
						reason: "denied" | "missing" | "unknown";
					} = { reason: "unknown" };
					if (
						reportIncludesRead &&
						!(await host.canInvestigate(
							scope,
							conversationId,
							input,
							(reason) => {
								investigationRefusal.reason = reason;
							},
						))
					)
						throw Object.assign(
							new Error(
								"The investigation result is unavailable because workspace access could not be verified.",
							),
							{
								code:
									investigationRefusal.reason === "denied"
										? "FORBIDDEN"
										: investigationRefusal.reason === "unknown"
											? "investigation_access_unavailable"
											: "investigation_conversation_missing",
							},
						);
					if (!stillRunning()) return;
					if (report && result.stopReason !== "aborted") {
						saveProgress(conversationId, turnId, {
							messages: result.appended,
						});
					}
					const lesson =
						input.runReport?.lessonAttemptId && result.stopReason === "answered"
							? suggestedRunLesson(result.text)
							: undefined;
					if (
						lesson &&
						input.runReport &&
						!unsavableTextError([lesson]) &&
						turnApprovals(host.store, turnId) === "clear" &&
						!host.events.tediApprovalIds(conversationId, turnId).length &&
						!chatWithoutMemory(host.store, conversationId)
					) {
						await host.memoryCuration
							.learnFromReport({
								scope,
								ownerId: input.actorId,
								agentId: input.tediId ?? scope.workspaceId,
								turnId,
								report: input.runReport,
								suggestion: lesson,
								stillRunning,
								tediId: input.tediId,
							})
							.catch((error: unknown) =>
								workspaceLog.warn("Workspace lesson could not be saved", {
									event: "workspace.lesson_proposal_failed",
									error,
									...host.diagnostics(),
								}),
							);
					}
					if (host.turn(turnId)?.status !== "running") return;
					persist(conversationId, turnId, result);
					if (
						!report &&
						result.stopReason === "answered" &&
						result.waitForApprovalId
					)
						host.approvals.waitForStagedApproval(
							host.turn(turnId)!,
							result.waitForApprovalId,
						);
					host.events.append(conversationId, {
						type: "assistant.done",
						turnId,
						messageId: turnId,
						text: result.text,
						model: result.model,
						...(usage ? { usage } : {}),
					});
					host.showOpenAppDrafts(conversationId, turnId);
					const stepLimit = result.stopReason === "step_ceiling";
					const runChanges =
						host.turn(turnId)?.status === "finished"
							? scheduledRunChanges(
									host.store,
									conversationId,
									turnId,
									result.text,
								)
							: undefined;
					if (
						(!ownComputer &&
							!report &&
							!isAgentBrowserTurn(input.actorKind, input.actorId)) ||
						stepLimit
					) {
						const firstText = host.store.exec<{ at: string }>(
							"SELECT at FROM events WHERE turn_id = ? AND type = 'assistant.delta' ORDER BY seq LIMIT 1",
							turnId,
						)[0]?.at;
						workspaceLog.info("Workspace turn usage", {
							event:
								plan.tediId && !ownComputer && !report
									? "workspace.tedi_turn_usage"
									: "workspace.turn_usage",
							...host.diagnostics(),
							traceId: turnId,
							reason: result.stopReason,
							durationMs: Date.now() - startedAt,
							// Where the wait for the first words went: our preparation
							// up to the model call, then the model's first answer text.
							planMs: plannedAt ? plannedAt - startedAt : null,
							modelCalledMs: modelCalledAt ? modelCalledAt - startedAt : null,
							firstTextMs: firstText ? Date.parse(firstText) - startedAt : null,
							inputTokens: usage?.inputTokens ?? null,
							cachedInputTokens: usage?.cachedInputTokens ?? null,
							cacheWriteTokens: result.usage?.cacheWrite ?? null,
							usagePartial: result.usage?.partial ?? null,
						});
					}
					host.events.append(conversationId, {
						type: "turn.finished",
						turnId,
						status: stepLimit
							? "error"
							: result.stopReason === "aborted"
								? "cancelled"
								: "done",
						...(stepLimit
							? { errorKind: "step_ceiling", error: STEP_LIMIT_NOTICE }
							: {}),
						...(runChanges ? { runChanges } : {}),
						durationMs: Date.now() - startedAt,
					});
					if (!report && result.stopReason !== "aborted")
						host.goals.settle(conversationId, turnId, result.text);
					if (result.stopReason === "answered") {
						answered = true;
						// Never delays the reply; a failure is logged and dropped. Naming
						// uses the organization's background model, which with Tedix
						// credits off must run on its own key. A chat answered on the
						// sender's computer is never sent elsewhere to be named.
						if (
							!ownComputer &&
							!report &&
							!isAgentBrowserTurn(input.actorKind, input.actorId)
						)
							trackWorkspaceWaitUntil(
								host.ctx,
								host.nameConversation(plan, result.text),
							);
						if (
							!ownComputer &&
							!report &&
							input.actorKind === "user" &&
							!isAgentBrowserTurn(input.actorKind, input.actorId)
						)
							trackWorkspaceWaitUntil(
								host.ctx,
								host.suggestNextMessage(scope, plan, input.actorId),
							);
						if (
							!onRunner &&
							input.tediId &&
							input.actorKind === "user" &&
							!report
						)
							trackWorkspaceWaitUntil(
								host.ctx,
								host.learnFromTurn(scope, turnId, {
									text: result.text,
									model: result.model,
								}),
							);
					}
				} catch (error) {
					const turn = host.turn(turnId);
					if (turn?.status !== "running") return;
					if (keepPi && !controller.signal.aborted) {
						// A rejected facet call can recover; retain only its safe reason.
						const key = `turn-retry-reason:${turnId}`;
						const reason = turnFailureReason(error);
						const previous = host.store.get<TurnRetryFailure>(key);
						const loggedReasons = previous?.loggedReasons ?? [];
						const [last] = host.store.exec<{ seq: number | null }>(
							"SELECT max(seq) AS seq FROM events WHERE turn_id = ?",
							turnId,
						);
						host.store.put<TurnRetryFailure>(key, {
							reason,
							eventSeq: last?.seq ?? 0,
							loggedReasons: loggedReasons.includes(reason)
								? loggedReasons
								: [...loggedReasons, reason],
						});
						if (!loggedReasons.includes(reason)) {
							workspaceLog.warn("Workspace turn will retry", {
								event: "workspace.turn_retry",
								traceId: turnId,
								reason,
								stage,
								...host.diagnostics(),
							});
						}
						await host.scheduleAlarm(Date.now() + 1_000);
						return;
					}
					const cancelled = controller.signal.aborted;
					const message = cancelled
						? "cancelled by user"
						: error instanceof Error
							? error.message
							: String(error);
					const guestProfileFailed = error instanceof GuestProfileError;
					const failure = guestProfileFailed
						? {
								error:
									"Chat couldn’t load this tedi’s profile. Wait a moment and try again.",
								errorKind: "service" as const,
							}
						: turnFailure(message);
					// A model error can quote the chat or a tool result.
					workspaceLog.warn(`Workspace turn did not finish (${turnId})`, {
						event: "workspace.turn_failed",
						traceId: turnId,
						reason: cancelled
							? "cancelled"
							: guestProfileFailed
								? "service"
								: turnFailureReason(error),
						stage: guestProfileFailed ? "guest_profile" : stage,
						durationMs: Date.now() - startedAt,
						...host.diagnostics(),
					});
					host.store.run(
						"UPDATE turns SET status = ?, error = ?, finished_at = ? WHERE turn_id = ?",
						cancelled ? "cancelled" : "failed",
						message,
						new Date().toISOString(),
						turnId,
					);
					const retrying =
						Boolean(input.runReport) &&
						!cancelled &&
						isRunReportOverload(message) &&
						(await host.queueRunReportRetry(turn));
					if (!retrying) host.showOpenAppDrafts(conversationId, turnId);
					if (!retrying)
						host.events.append(conversationId, {
							type: "turn.finished",
							turnId,
							status: cancelled ? "cancelled" : "error",
							...(cancelled ? { error: message } : failure),
							durationMs: Date.now() - startedAt,
						});
					if (!cancelled) host.chatSchedules.pauseAfterFailure(turnId, message);
					// A goal never runs on past a Stop or a failure, a credit cap included.
					if (!report)
						host.goals.end(
							conversationId,
							turnId,
							cancelled ? "stopped" : "failed",
							cancelled ? undefined : failure.error,
						);
				} finally {
					resumeChecks.delete(turnId);
					host.running.delete(turnId);
					if (!keepPi || host.turn(turnId)?.status !== "running") {
						if (host.turn(turnId)?.status !== "running") {
							host.store.delete(`turn-retry-reason:${turnId}`);
							deletePiCheckpoint(host.ctx.storage, piCheckpointKey(turnId));
							host.store.delete(piApprovalKey(turnId));
							host.store.delete(replyStartKey(turnId));
						}
						host.forgetBrowserView(conversationId, turnId);
						host.stagedReceipts.delete(turnId);
						host.codeRuns.delete(turnId);
						host.forgetTurnConnections(turnId);
						host.viewsShown.delete(turnId);
						host.toolImagesShown.delete(turnId);
						host.turnPolicies.delete(turnId);
						host.store.delete(`approve-all:${turnId}`);
						handOff = host.store.get<HandOff>(`hand-off:${turnId}`);
						if (handOff) host.store.delete(`hand-off:${turnId}`);
						for (const wake of host.waiters.get(turnId) ?? []) wake();
						host.waiters.delete(turnId);
					}
					if (answered && (input.denialAcknowledgment || input.control))
						await continueConversation();
				}
				// A hand-off answers next; what the person sent too late for this turn
				// starts the turn after. A stopped turn handed its unread messages back.
				const handed =
					answered &&
					!!handOff &&
					(await host
						.startHandOff(scope, conversationId, turnId, input, handOff)
						.then(
							() => true,
							(error: unknown) => {
								workspaceLog.warn("A hand-off did not start a turn", {
									event: "workspace.hand_off_not_started",
									error,
									...host.diagnostics(),
								});
								return false;
							},
						));
				await continueConversation(handed);
				if (input.runReport)
					await host.reconcileConversationWork(
						scope,
						conversationId,
						input.runReport.workItemId,
					);
				if (
					!host.runningTurnIn(conversationId) &&
					host.hasPendingWorkReports(conversationId)
				)
					await host.scheduleAlarm(Date.now());
			},
			true,
		);
	}

	return {
		resumeInterruptedPiTurn,
		piCheckpoint,
		execute,
		checkPiAccess,
	};
}
