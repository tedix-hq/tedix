import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { isLocalChatModelId } from "@tedix/api-contract/schemas/runner-chat-turn";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { MEMORY_POLICY_DEFAULTS } from "@tedix/api-contract/schemas/memory-policy";
import { tenantStoreName } from "@tedix/db/tenant-store/router";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { WorkspaceImageAttachment } from "./attachments";
import { trackWorkspaceWaitUntil, withWorkspaceCoreStore } from "./core-store";
import type { WorkspaceDoHost } from "./workspace-do-host";
import {
	usesWorkspacePiPilot,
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
	workspaceSessionAccess,
} from "./session-access";
import { toTurnUsage, type TurnResult } from "./turn-loop";
import { turnFailure } from "./turn-failure";
import type { createWorkspaceApprovals } from "./workspace-approvals";
import type {
	HandOff,
	TurnPolicy,
	WorkspaceCodeRun,
} from "./workspace-binding-call";
import { loopbackEnv } from "./workspace-binding-loopback";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { TurnPlan } from "./workspace-plan-types";
import { isAgentBrowserTurn } from "./workspace-turn-input";
import { hasTurnFacet, runIsolated } from "./workspace-turn-facet";
import { executeTurn } from "./workspace-turn-loop";
import type { createWorkspaceTurnModels } from "./workspace-turn-models";
import { GuestProfileError } from "./workspace-guest-profile";
import type { createWorkspaceTurnRecords } from "./workspace-turn-records";
import {
	chooseFileSearch,
	chooseInvestigationFile,
	type InvestigationRead,
	investigationUsage,
} from "./workspace-investigation";

/** Turns with more history than this run in their own facet. */
export const ISOLATE_AFTER_MESSAGES = 40;

interface TurnCheckpoint {
	step: number;
	seq: number;
	text: string;
	modelId?: string;
	explicitModelPick?: boolean;
	focus?: WorkspaceChatFocus;
}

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
	readonly events: Pick<SqlEventLedger, "ofTurn" | "append" | "latestSeq">;
	readonly running: Pick<
		Map<string, AbortController>,
		"set" | "delete" | "has"
	>;
	readonly diagnostics: (
		more?: () => Partial<WorkspaceLogFields>,
	) => Partial<WorkspaceLogFields>;
	readonly ctx: DurableObjectState;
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
	readonly sandbox: WorkspaceSandbox;
	readonly startCodeRun: WorkspaceDoHost["startCodeRun"];
	readonly endCodeRun: WorkspaceDoHost["endCodeRun"];
	readonly codeTimeoutMs: () => number;
	readonly takeQueuedMessages: WorkspaceDoHost["takeQueuedMessages"];
	readonly approvals: Pick<
		ReturnType<typeof createWorkspaceApprovals>,
		"waitForStagedApproval"
	>;
	readonly showOpenAppDrafts: (conversationId: string, turnId: string) => void;
	readonly nameConversation: (plan: TurnPlan, reply: string) => Promise<void>;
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
}

export class WorkspaceResumeAccessUnavailableError extends Error {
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
		const session = {
			scope,
			actorId: input.actorId,
			actorKind: input.actorKind,
			scopes: null,
		};
		const access = await workspaceSessionAccess(host.env, session, true);
		if (access === "denied")
			throw new Error(
				"Chat could not resume because workspace access was denied.",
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
		if (!checkpoint || !usesWorkspacePiPilot(host.env, scope)) return false;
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
				undefined,
				checkpoint,
			),
		);
		return true;
	}

	function resumeInterruptedTurn(scope: WorkspaceScope, row: TurnRow): boolean {
		const turnId = row.turn_id;
		const key = `turn-checkpoint:${turnId}`;
		const checkpoint = host.store.get<TurnCheckpoint>(key);
		if (!checkpoint || !row.tedi_id || row.actor_kind !== "user") return false;
		// Claim before launching so even another reset during recovery cannot loop.
		host.store.delete(key);
		if (
			host.events
				.ofTurn(turnId, "assistant.delta")
				.some((event) => event.seq > checkpoint.seq)
		)
			return false;
		for (const event of host.events.ofTurn(turnId, "step.started")) {
			if (event.type !== "step.started" || event.seq <= checkpoint.seq)
				continue;
			host.events.append(row.conversation_id, {
				type: "step.finished",
				turnId,
				stepId: event.stepId,
				status: "error",
				error: "Planning restarted when the workspace restarted.",
				durationMs: Date.now() - Date.parse(event.at),
			});
		}
		const controller = new AbortController();
		host.running.set(turnId, controller);
		workspaceLog.info("Workspace is resuming an interrupted reply", {
			event: "workspace.turn_resuming",
			traceId: turnId,
			...host.diagnostics(),
		});
		host.ctx.waitUntil(
			execute(
				scope,
				turnId,
				row.conversation_id,
				{
					actorId: row.actor_id,
					actorKind: "user",
					tediId: row.tedi_id,
					text: checkpoint.text,
					modelId: checkpoint.modelId,
					focus: checkpoint.focus,
					isolate: false,
				},
				controller,
				checkpoint.explicitModelPick ?? checkpoint.modelId !== undefined,
				checkpoint.step,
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
		resumeStep?: number,
		recoveredPi?: PiCheckpoint,
	) {
		return withWorkspaceCoreStore(
			host.env,
			host.ctx,
			async () => {
				const startedAt = Date.now();
				let answered = false;
				let keepPi = false;
				let handOff: HandOff | undefined;
				const report = Boolean(input.runReport || input.commandReport);
				try {
					if (recoveredPi) await resumeChecks.get(turnId);
					else if (resumeStep !== undefined || input.checkoutContinuation)
						await verifyResume(scope, input);
					controller.signal.throwIfAborted();
					const stillRunning = () =>
						!controller.signal.aborted &&
						host.turn(turnId)?.status === "running";
					const memoryRequest =
						input.actorKind === "user" &&
						!report &&
						!input.fromAppId &&
						!input.scheduledTask &&
						!input.handedFrom
							? parseMemoryRequest(input.text)
							: undefined;
					if (memoryRequest) {
						const text = await host.memoryCuration.respond(
							scope,
							input.actorId,
							turnId,
							memoryRequest,
							stillRunning,
							input.tediId,
							input.memberChat,
						);
						if (!text || !stillRunning()) return;
						const model = "workspace-memory";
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
							messages: [{ ...message, content: [...message.content] }],
						});
						persist(conversationId, turnId, {
							text,
							model,
							appended: [],
							steps: 0,
							usage: null,
							stopReason: "answered",
							approvalsRequested: 0,
							addedMessages: 0,
						});
						host.events.append(conversationId, {
							type: "assistant.done",
							turnId,
							messageId: turnId,
							text,
							model,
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
					const local = isLocalChatModelId(plan.modelId);
					const onRunner =
						recoveredPi?.onRunner ??
						(local ||
							usesMemberRunnerForWorkspaceTurn(
								await creditsOff(scope.organizationId),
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
					// A run's report may not act: its code is refused, and what the
					// person writes meanwhile is left to a turn of its own.
					const pilot = usesWorkspacePiPilot(host.env, scope);
					const isolate =
						!pilot &&
						!onRunner &&
						!report &&
						(input.isolate ?? plan.history.length > ISOLATE_AFTER_MESSAGES);
					const canCheckpoint =
						!onRunner &&
						resumeStep === undefined &&
						!report &&
						!isolate &&
						input.actorKind === "user" &&
						Boolean(input.tediId) &&
						!input.fromAppId &&
						!input.handedFrom &&
						plan.history.length === 0;
					// Written before the model call, so a reset mid-turn shows its size.
					workspaceLog.info("Workspace turn running", {
						event: "workspace.turn_running",
						isolated: isolate,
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
						await host.scheduleAlarm(Date.now());
						controller.signal.throwIfAborted();
						const result = await Promise.resolve(
							workspacePiFacet(host.ctx, conversationId).run(plan, {
								onRunner,
								report,
								restart: !recoveredPi,
							}),
						).catch((error: unknown) => {
							keepPi = true;
							throw error;
						});
						if (result.stopReason === "failed") throw new Error(result.error);
						return result;
					}
					const result = pilot
						? await runPi()
						: isolate
							? await runIsolated(
									host.ctx,
									plan,
									controller.signal,
									(progress, sequence) =>
										saveProgress(conversationId, turnId, progress, sequence),
								)
							: await executeTurn(plan, {
									env: host.env,
									sandbox: host.sandbox,
									model: investigationModel ?? modelFor(plan),
									codeRuns: {
										env: (runId, operationId) =>
											loopbackEnv(host.ctx.exports.WorkspaceBindingLoopback, {
												objectName: tenantStoreName(scope),
												scope,
												turnId,
												runId,
												operationId,
											}),
										start: (runId, supportsImages) =>
											host.startCodeRun(scope, turnId, runId, supportsImages),
										end: (runId, operationId) =>
											host.endCodeRun(scope, turnId, runId, operationId),
										timeoutMs: host.codeTimeoutMs(),
									},
									emit: (event) => {
										if (!report || event.type !== "text_delta")
											emitLoopEvent(conversationId, turnId, event);
									},
									save: (progress) => {
										if (!report) saveProgress(conversationId, turnId, progress);
									},
									takeAdded: () =>
										report || local
											? []
											: host.takeQueuedMessages(scope, turnId),
									beforeModel: canCheckpoint
										? (step) =>
												host.store.put(`turn-checkpoint:${turnId}`, {
													step,
													seq: host.events.latestSeq(),
													text: input.text,
													modelId: input.modelId,
													explicitModelPick,
													focus: input.focus,
												} satisfies TurnCheckpoint)
										: undefined,
									resumeStep,
									signal: controller.signal,
								});
					if (result.stopReason === "parked") {
						keepPi = true;
						// Also covers a person deciding while the park is committing.
						await host.scheduleAlarm(Date.now());
						return;
					}
					if (host.turn(turnId)?.status !== "running") return;
					const wait = pilot
						? host.store.get<PiApprovalRegistration>(piApprovalKey(turnId))
						: undefined;
					if (
						wait?.yieldedReply !== undefined &&
						result.stopReason === "answered"
					) {
						result.text = wait.yieldedReply;
						result.waitForApprovalId = wait.approvalId;
					}
					if (selectionUsage !== undefined)
						result.usage = investigationUsage(selectionUsage, result.usage);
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
					if (
						reportIncludesRead &&
						!(await host.canInvestigate(scope, conversationId, input))
					)
						throw new Error(
							"The investigation result is unavailable because workspace access could not be verified.",
						);
					if (!stillRunning()) return;
					if (report && result.stopReason !== "aborted") {
						// Old report turns may have saved a provisional message before they failed.
						host.store.run("DELETE FROM messages WHERE turn_id = ?", turnId);
						saveProgress(conversationId, turnId, {
							messages: result.appended,
						});
					}
					const lesson =
						input.runReport?.lessonAttemptId && result.stopReason === "answered"
							? suggestedRunLesson(result.text)
							: undefined;
					if (lesson && input.runReport && !unsavableTextError([lesson])) {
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
					host.events.append(conversationId, {
						type: "turn.finished",
						turnId,
						status: result.stopReason === "aborted" ? "cancelled" : "done",
						durationMs: Date.now() - startedAt,
					});
					if (result.stopReason !== "aborted") {
						answered = true;
						// Never delays the reply; a failure is logged and dropped. Naming
						// uses the organization's background model, which with Tedix
						// credits off must run on its own key. A chat with a model on the
						// sender's computer is never sent elsewhere to be named.
						if (
							!local &&
							!report &&
							!isAgentBrowserTurn(input.actorKind, input.actorId)
						)
							trackWorkspaceWaitUntil(
								host.ctx,
								host.nameConversation(plan, result.text),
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
						await host.scheduleAlarm(Date.now() + 1_000);
						return;
					}
					if (hasTurnFacet(host.ctx, turnId)) {
						// The sender could not be reached. Keep this turn open until
						// the workspace alarm has recovered its last message batch.
						await host.scheduleAlarm(Date.now());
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
					// The message stays on the turn; a model error can quote the chat.
					workspaceLog.warn(`Workspace turn did not finish (${turnId})`, {
						event: "workspace.turn_failed",
						traceId: turnId,
						reason: cancelled ? "cancelled" : failure.errorKind,
						// A test chat holds no private text, so its cause can be logged.
						...(!cancelled && isAgentBrowserTurn(input.actorKind, input.actorId)
							? { cause: message.slice(0, 300) }
							: {}),
						...(guestProfileFailed && !cancelled
							? { stage: "guest_profile" }
							: {}),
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
				} finally {
					resumeChecks.delete(turnId);
					host.running.delete(turnId);
					if (!keepPi || host.turn(turnId)?.status !== "running") {
						if (host.turn(turnId)?.status !== "running") {
							deletePiCheckpoint(host.ctx.storage, piCheckpointKey(turnId));
							host.store.delete(piApprovalKey(turnId));
						}
						host.forgetBrowserView(conversationId, turnId);
						host.stagedReceipts.delete(turnId);
						host.codeRuns.delete(turnId);
						host.forgetTurnConnections(turnId);
						host.viewsShown.delete(turnId);
						host.toolImagesShown.delete(turnId);
						host.turnPolicies.delete(turnId);
						host.store.delete(`turn-checkpoint:${turnId}`);
						host.store.delete(`approve-all:${turnId}`);
						handOff = host.store.get<HandOff>(`hand-off:${turnId}`);
						if (handOff) host.store.delete(`hand-off:${turnId}`);
						for (const wake of host.waiters.get(turnId) ?? []) wake();
						host.waiters.delete(turnId);
					}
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
		resumeInterruptedTurn,
		resumeInterruptedPiTurn,
		piCheckpoint,
		execute,
		checkPiAccess,
	};
}
