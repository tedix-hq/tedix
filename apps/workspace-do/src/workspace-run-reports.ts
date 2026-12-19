import type { WorkspaceImageAttachment } from "./attachments";
import {
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machine-constants";
import { MACHINE_REQUEST_BUSY } from "@tedix/api-contract/schemas/workspace-machine";
import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import { workLinkKey } from "./conversation-work";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import { workspaceMachine, type MachineService } from "./machine";
import {
	defaultWorkspaceModelId,
	type WorkspaceModelChoice,
} from "./model-catalog";
import {
	type AgentRunReport,
	isRunReportOverload,
	RUN_OUTCOME_LINE,
	runEndedNotice,
	runEndedReportId,
	runReportPrompt,
} from "./run-report";
import type { WorkspaceStorage } from "./runtime";
import type { WireEventBody } from "./wire-events";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDoHost } from "./workspace-do-host";
import { listKvKeys } from "./workspace-do-storage";
import {
	approvalSummaryLabel,
	COMMAND_SUMMARY_PREFIX,
	commandOutcome,
	commandResultPath,
	commandSummaryKey,
	commandSummaryPrompt,
	type CommandOutcome,
	type CommandFileRead,
	type CommandSummary,
} from "./workspace-command-summary";

// D1 can refuse requests for the remainder of its ten-second resource window.
const RUN_REPORT_RETRY_MS = 11_000;
const RUN_REPORT_RETRIES_KEY = "run-report-retries";
const COMMAND_SUBSCRIPTION_PREFIX = "command-subscription:";
const COMMAND_POLL_MS = 10_000;
const COMMAND_RETRY_MS = 30_000;
const COMMAND_SUBSCRIPTION_MS =
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS +
	MACHINE_COMMAND_ANSWER_WINDOW_MS +
	10 * 60_000;

type CommandSubscription = {
	conversationId: string;
	sourceTurnId: string;
	callId: string;
	due: number;
	expires: number;
	readAfter?: CommandFileRead;
};

interface Host {
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: SqlEventLedger;
	readonly running: Map<string, AbortController>;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(): Partial<WorkspaceLogFields>;
	turn(turnId: string): TurnRow | undefined;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	ensureConversation(
		conversationId: string | null,
		firstText: string,
		now: string,
	): string;
	scheduleAlarm(due: number): Promise<void>;
	machineService(): MachineService;
	onlyOpenableBy(scope: WorkspaceScope, userId: string): Promise<boolean>;
	canReportCommand(
		scope: WorkspaceScope,
		userId: string,
		tediId: string | null,
	): Promise<boolean>;
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean;
	assertConversationWritable(conversationId: string): void;
	sendTurn: WorkspaceDoHost["sendTurn"];
	execute(
		scope: WorkspaceScope,
		turnId: string,
		conversationId: string,
		input: TurnRequest & { imageAttachments?: WorkspaceImageAttachment[] },
		controller: AbortController,
	): Promise<unknown>;
	configuredModels(): WorkspaceModelChoice[];
	personChatModelRef(): string | undefined;
}

/** Replies in a conversation about a run it started, and their retries after an overload. */
export function createWorkspaceRunReports(host: Host) {
	const startingReports = new Set<string>();

	async function combineBackgroundResults(
		turn: { turnId: string; conversationId: string },
		input: { jobs?: unknown },
	) {
		const jobs = input?.jobs;
		if (
			typeof jobs !== "number" ||
			!Number.isInteger(jobs) ||
			jobs < 2 ||
			jobs > 8
		)
			throw new Error(
				"Name the number of background jobs to combine (2 to 8).",
			);
		const key = commandSummaryKey(turn.turnId);
		const now = Date.now();
		const existing = host.store.get<CommandSummary>(key);
		if (existing && existing.jobs !== jobs)
			throw new Error(
				"This turn already has a different number of jobs to combine.",
			);
		if (!existing)
			host.store.put<CommandSummary>(key, {
				conversationId: turn.conversationId,
				sourceTurnId: turn.turnId,
				jobs,
				due: now + COMMAND_POLL_MS,
				expires: now + COMMAND_SUBSCRIPTION_MS,
				calls: {},
			});
		await host.scheduleAlarm(now + COMMAND_POLL_MS);
		return {
			jobs,
			next: "Submit the jobs in this turn. The chat will give one combined answer when they finish.",
		};
	}

	async function subscribeCommand(
		turn: { turnId: string; conversationId: string },
		callId: string,
		summaryLabel?: string,
		readAfter?: CommandFileRead,
	) {
		const key = `${COMMAND_SUBSCRIPTION_PREFIX}${callId}`;
		const due = Date.now() + COMMAND_POLL_MS;
		const summaryKey = commandSummaryKey(turn.turnId);
		const summary = host.store.get<CommandSummary>(summaryKey);
		if (summaryLabel && summary?.conversationId === turn.conversationId) {
			host.store.put(summaryKey, {
				...summary,
				due: Math.min(summary.due, due),
				calls: { ...summary.calls, [callId]: summaryLabel },
			});
			await host.scheduleAlarm(due);
			return;
		}
		if (!host.store.get(key))
			host.store.put<CommandSubscription>(key, {
				conversationId: turn.conversationId,
				sourceTurnId: turn.turnId,
				callId,
				due,
				expires: Date.now() + COMMAND_SUBSCRIPTION_MS,
				...(readAfter && !summary ? { readAfter } : {}),
			});
		await host.scheduleAlarm(due);
	}

	function readScopedCommand(
		scope: WorkspaceScope,
		source: TurnRow,
		callId: string,
	) {
		return host.machineService().useMachine({
			...scope,
			op: "pollCommandEnded",
			callId,
			conversationId: source.conversation_id,
			sourceTurnId: source.turn_id,
			userId: source.actor_id,
			tediId: source.tedi_id ?? undefined,
			...(source.status === "finished" ? { allowRecovery: true as const } : {}),
		});
	}

	async function flushCommandSummaries(scope: WorkspaceScope): Promise<number> {
		let next = Infinity;
		for (const key of listKvKeys(host.ctx.storage.kv, COMMAND_SUMMARY_PREFIX)) {
			const summary = host.store.get<CommandSummary>(key);
			if (!summary) continue;
			const { sourceTurnId, conversationId, due, expires } = summary;
			const now = Date.now();
			const reportId = `command-summary-reply:${sourceTurnId}`;
			const source = host.turn(sourceTurnId);
			if (
				host.turn(reportId) ||
				source?.actor_kind !== "user" ||
				source.status === "cancelled" ||
				source.conversation_id !== conversationId ||
				!host.hasConversation(scope, conversationId)
			) {
				host.store.delete(key);
				continue;
			}
			const reschedule = (at: number) => {
				const current = host.store.get<CommandSummary>(key);
				if (!current) return;
				host.store.put(key, { ...current, due: at });
				next = Math.min(next, at);
			};
			if (due > now) {
				next = Math.min(next, due);
				continue;
			}
			if (host.runningTurnIn(conversationId)) {
				reschedule(now + COMMAND_POLL_MS);
				continue;
			}
			try {
				const approvals = host.store
					.exec<{ args: string; status: string }>(
						"SELECT args, status FROM approvals WHERE turn_id = ? AND conversation_id = ? AND binding = 'machine' AND method = 'call' AND status != 'applied' ORDER BY rowid",
						sourceTurnId,
						conversationId,
					)
					.flatMap(({ args, status }) => {
						const label = approvalSummaryLabel(args);
						return label ? [{ label, status }] : [];
					});
				if (
					now < expires &&
					approvals.some(
						({ status }) => status === "pending" || status === "approved",
					)
				) {
					reschedule(now + COMMAND_POLL_MS);
					continue;
				}
				const calls = Object.entries(summary.calls);
				if (
					!(await host.canReportCommand(scope, source.actor_id, source.tedi_id))
				) {
					host.store.delete(key);
					continue;
				}
				const results = await Promise.all(
					calls.map(([callId]) => readScopedCommand(scope, source, callId)),
				);
				if (
					results.some(
						(result) =>
							result.status === "refused" &&
							result.message === MACHINE_REQUEST_BUSY,
					)
				)
					throw new Error("The machine service is busy");
				if (
					results.some((result) => result.status !== "commandEvent") ||
					!host.hasConversation(scope, conversationId)
				) {
					host.store.delete(key);
					continue;
				}
				// An approval may have queued another command while the checks yielded.
				const current = host.store.get<CommandSummary>(key);
				if (!current) continue;
				if (
					Object.keys(current.calls).length !== calls.length ||
					host.runningTurnIn(conversationId)
				) {
					reschedule(now + COMMAND_POLL_MS);
					continue;
				}
				if (
					now < expires &&
					results.some(
						(result) => result.status === "commandEvent" && !result.terminal,
					)
				) {
					reschedule(now + COMMAND_POLL_MS);
					continue;
				}
				const jobs: { label: string; outcome: CommandOutcome }[] = calls.map(
					([callId, label], index) => {
						const result = results[index];
						const terminal =
							result?.status === "commandEvent" ? result.terminal : null;
						if (!terminal)
							return {
								label,
								outcome: { status: "No final result was available" },
							};
						if (
							terminal.event.data.organization_id !== scope.organizationId ||
							terminal.event.data.call_id !== callId ||
							terminal.call.callId !== callId ||
							terminal.call.tool !== "run_command" ||
							terminal.call.status !== terminal.event.data.status
						)
							throw new Error("Machine completion did not match the summary");
						return { label, outcome: commandOutcome(terminal.call) };
					},
				);
				for (const { label, status } of approvals) {
					jobs.push({
						label,
						outcome: {
							status:
								status === "denied"
									? "Did not run: approval was denied"
									: status === "failed"
										? "Did not produce a result: the approved request failed"
										: status === "approved"
											? "Approved, but no command result was available"
											: "Did not run: still awaiting approval",
						},
					});
				}
				while (jobs.length < summary.jobs)
					jobs.push({
						label: "Unsubmitted job",
						outcome: { status: "No machine call was queued" },
					});
				const [request] = host.events.ofTurn(sourceTurnId, "turn.started");
				if (request?.type !== "turn.started") {
					host.store.delete(key);
					continue;
				}
				host.assertConversationWritable(conversationId);
				await host.sendTurn(
					scope,
					{
						turnId: reportId,
						conversationId,
						actorId: source.actor_id,
						actorKind: "user",
						tediId: source.tedi_id ?? undefined,
						modelId: request.requestedModelId,
						text: commandSummaryPrompt(request.text, jobs),
						commandReport: true,
					},
					"Background job results",
				);
				host.store.delete(key);
			} catch (error) {
				workspaceLog.warn("Workspace command summary is still queued", {
					event: "workspace.command_summary_pending",
					error,
					...host.diagnostics(),
				});
				if (now >= expires) host.store.delete(key);
				else reschedule(now + COMMAND_RETRY_MS);
			}
		}
		return next;
	}

	async function flushCommandReports(scope: WorkspaceScope): Promise<number> {
		const storage = host.ctx.storage.kv;
		let next = await flushCommandSummaries(scope);
		for (const key of listKvKeys(storage, COMMAND_SUBSCRIPTION_PREFIX)) {
			const subscription = storage.get<CommandSubscription>(key);
			if (!subscription) continue;
			const { callId, conversationId, sourceTurnId, due, expires, readAfter } =
				subscription;
			const followupId = `command-file-reply:${sourceTurnId}`;
			const now = Date.now();
			const source = host.turn(sourceTurnId);
			if (
				now >= expires ||
				source?.actor_kind !== "user" ||
				source.status === "cancelled" ||
				source.conversation_id !== conversationId ||
				(readAfter && host.turn(followupId)) ||
				!host.hasConversation(scope, conversationId)
			) {
				storage.delete(key);
				continue;
			}
			const reschedule = (at: number) => {
				storage.put(key, { ...subscription, due: at });
				next = Math.min(next, at);
			};
			if (due > now) {
				next = Math.min(next, due);
				continue;
			}
			if (source.status === "running") {
				reschedule(now + COMMAND_POLL_MS);
				continue;
			}
			try {
				const result = await readScopedCommand(scope, source, callId);
				if (
					result.status === "refused" &&
					result.message === MACHINE_REQUEST_BUSY
				) {
					reschedule(now + COMMAND_RETRY_MS);
					continue;
				}
				if (result.status !== "commandEvent") {
					if (readAfter && host.hasConversation(scope, conversationId)) {
						host.assertConversationWritable(conversationId);
						postNotice(
							scope,
							conversationId,
							{
								type: "agent_run.ended",
								turnId: `command-file-unavailable:${callId}`,
								text: "The background result could not be accessed. The follow-up file read did not run.",
							},
							key,
						);
					} else storage.delete(key);
					continue;
				}
				if (!result.terminal) {
					reschedule(now + COMMAND_POLL_MS);
					continue;
				}
				const { event, call } = result.terminal;
				if (
					event.data.organization_id !== scope.organizationId ||
					event.data.call_id !== callId ||
					call.callId !== callId ||
					call.tool !== "run_command" ||
					call.status !== event.data.status
				)
					throw new Error("Machine completion did not match the subscription");
				// A move may have started while the authority check was in flight.
				if (!host.hasConversation(scope, conversationId)) {
					storage.delete(key);
					continue;
				}
				host.assertConversationWritable(conversationId);
				const [request] = readAfter
					? host.events.ofTurn(sourceTurnId, "turn.started")
					: [];
				const path =
					readAfter &&
					source.status === "finished" &&
					request?.type === "turn.started" &&
					!request.fromAppId &&
					!request.commandReport &&
					!request.runReport
						? commandResultPath(call, readAfter)
						: undefined;
				if (readAfter && path && request?.type === "turn.started") {
					if (host.runningTurnIn(conversationId)) {
						reschedule(now + COMMAND_POLL_MS);
						continue;
					}
					const { pathPattern: _, ...location } = readAfter;
					await host.sendTurn(
						scope,
						{
							turnId: followupId,
							conversationId,
							actorId: source.actor_id,
							actorKind: "user",
							tediId: source.tedi_id ?? undefined,
							modelId: request.requestedModelId,
							text: `Answer the original request from the saved file read below. If the file could not be read, say so.\n\nOriginal request: ${wrapUntrustedInput(request.text, "original_request")}`,
							commandReport: true,
							commandFileRead: { machine: call.machine, path, ...location },
						},
						"Background command follow-up",
					);
					storage.delete(key);
					continue;
				}
				const turnId = `agent-run-ended:${event.eventId}`;
				const status =
					event.data.status === "expired"
						? "expired before the machine picked it up"
						: event.data.status === "failed"
							? "failed"
							: "ended";
				const output = (call.error ?? call.result ?? "")
					.trim()
					.slice(0, 2_000)
					.toWellFormed();
				postNotice(
					scope,
					conversationId,
					{
						type: "agent_run.ended",
						turnId,
						text: `The background command on ${call.machine} ${status}.${readAfter ? " The follow-up file read did not run." : ""}${output ? `\n\n${output}` : ""}`,
					},
					key,
				);
			} catch (error) {
				workspaceLog.warn("Workspace command report is still queued", {
					event: "workspace.command_report_pending",
					error,
					...host.diagnostics(),
				});
				reschedule(now + COMMAND_RETRY_MS);
			}
		}
		return next;
	}

	async function readCommandFile(
		scope: WorkspaceScope,
		conversationId: string,
		input: TurnRequest,
		signal: AbortSignal,
	): Promise<string> {
		const { machine, path, folder, workspace } = input.commandFileRead!;
		try {
			// In a shared workspace, even Auto needs approval for computer reads.
			if (!(await host.onlyOpenableBy(scope, input.actorId)))
				return "File read did not run: reading a computer from this workspace requires approval.";
			if (!host.hasConversation(scope, conversationId))
				return "File read refused: the original conversation is no longer available.";
			host.assertConversationWritable(conversationId);
			const result = await workspaceMachine({
				scope,
				userId: input.actorId,
				tediId: input.tediId,
				api: host.machineService(),
				signal,
				waitForFile: true,
			}).call({
				machine,
				tool: "read_file",
				input: {
					path,
					...(folder ? { folder } : {}),
					...(workspace ? { workspace } : {}),
				},
			});
			if (!(await host.onlyOpenableBy(scope, input.actorId)))
				return "The file result is unavailable because the workspace's access changed.";
			return [
				`Path: ${wrapUntrustedInput(path, "file_path")}`,
				`File read status: ${result.status}`,
				"error" in result && result.error
					? result.error
					: "result" in result && result.result
						? result.result
						: "No file contents were returned.",
			].join("\n");
		} catch {
			signal.throwIfAborted();
			workspaceLog.warn(
				"The background command follow-up could not read the file",
				{
					event: "workspace.command_file_read_failed",
					...host.diagnostics(),
				},
			);
			return "File read failed or was refused by the computer. No file contents were returned.";
		}
	}

	function postNotice(
		scope: WorkspaceScope,
		conversationId: string,
		event: Extract<
			WireEventBody,
			{ type: "agent_run.ended" | "agent_run.question" }
		>,
		subscriptionKey?: string,
	) {
		host.ctx.storage.transactionSync(() => {
			if (!host.store.get(event.turnId)) {
				if (!subscriptionKey)
					host.ensureConversation(conversationId, "", new Date().toISOString());
				host.store.put("activity-scope", scope);
				host.events.append(conversationId, event);
				host.store.put(event.turnId, true);
			}
			if (subscriptionKey) host.store.delete(subscriptionKey);
		});
	}

	/**
	 * The API reports on a run started from a conversation here. When the run
	 * ended, whoever started it (that tedi, else the workspace agent) replies
	 * in that conversation, in a turn of the person who started it; the turn
	 * only writes the reply. A conversation that is working, or a run whose
	 * starting turn is gone, gets a plain notice instead. A question shows the
	 * run's card again at the end of the conversation, where the person
	 * answers it. Each report is posted once.
	 */
	async function reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<{ turnId: string } | null> {
		host.bindScope(scope);
		if (
			report.kind === "ended" &&
			host.store.get(workLinkKey(report.conversationId, report.workItemId))
		) {
			// The MCP event subscription reports this settlement to the same tedi.
			return null;
		}
		const noticeId =
			report.kind === "question"
				? `agent-run-question:${report.attemptId}:${report.seq}`
				: runEndedReportId(report.attemptId);
		if (startingReports.has(noticeId) || host.store.get(noticeId)) return null;
		host.store.put("activity-scope", scope);
		const notice = (event: Parameters<typeof postNotice>[2]) =>
			postNotice(scope, report.conversationId, event);
		if (report.kind === "question") {
			notice({
				type: "agent_run.question",
				turnId: noticeId,
				workItemId: report.workItemId,
				title: report.title,
				executor: report.executor,
			});
			return null;
		}
		const source = report.sourceTurnId
			? host.turn(report.sourceTurnId)
			: undefined;
		const plain = () =>
			notice({
				type: "agent_run.ended",
				turnId: noticeId,
				text: runEndedNotice(report),
				workItemId: report.workItemId,
				title: report.title,
			});
		if (
			source?.conversation_id !== report.conversationId ||
			source.actor_kind !== "user" ||
			host.runningTurnIn(report.conversationId)
		) {
			plain();
			return null;
		}
		startingReports.add(noticeId);
		let started: Awaited<ReturnType<Host["sendTurn"]>>;
		try {
			started = await host.sendTurn(
				scope,
				{
					turnId: noticeId,
					conversationId: report.conversationId,
					actorId: source.actor_id,
					actorKind: "user",
					...(source.tedi_id ? { tediId: source.tedi_id } : {}),
					text: runReportPrompt(report),
					runReport: {
						workItemId: report.workItemId,
						title: report.title,
						lessonAttemptId: report.attemptId,
					},
				},
				`${RUN_OUTCOME_LINE[report.outcome]}: ${report.title}`,
			);
		} catch (error) {
			workspaceLog.warn("The run report did not start a turn", {
				event: "workspace.run_report_failed",
				error,
				...host.diagnostics(),
			});
			plain();
			return null;
		} finally {
			startingReports.delete(noticeId);
		}
		host.store.put(noticeId, true);
		return { turnId: started.turnId };
	}

	/** Whether a turn reports on a run: it writes a reply and runs no code. */
	function reportsRun(turnId: string): boolean {
		const [started] = host.events.ofTurn(turnId, "turn.started");
		return (
			started?.type === "turn.started" &&
			Boolean(started.runReport || started.commandReport)
		);
	}

	function runReportRetries() {
		return host.store.get<Record<string, number>>(RUN_REPORT_RETRIES_KEY) ?? {};
	}

	async function queueRunReportRetry(turn: TurnRow): Promise<boolean> {
		const turnId = turn.turn_id;
		const pending = runReportRetries();
		if (
			pending[turnId] !== undefined ||
			host.store.get(`run-report-retried:${turnId}`)
		)
			return false;
		const due = Date.now() + RUN_REPORT_RETRY_MS;
		host.ctx.storage.transactionSync(() => {
			host.store.put(RUN_REPORT_RETRIES_KEY, { ...pending, [turnId]: due });
			host.events.append(turn.conversation_id, {
				type: "turn.retrying",
				turnId,
			});
		});
		await host.scheduleAlarm(due);
		return true;
	}

	function retryRunReports(scope: WorkspaceScope) {
		const pending = runReportRetries();
		const now = Date.now();
		for (const [turnId, due] of Object.entries(pending)) {
			if (due > now) continue;
			const turn = host.turn(turnId);
			const [started] = host.events.ofTurn(turnId, "turn.started");
			if (
				turn?.status !== "failed" ||
				!isRunReportOverload(turn.error) ||
				started?.type !== "turn.started" ||
				!started.runReport
			) {
				delete pending[turnId];
				continue;
			}
			if (host.runningTurnIn(turn.conversation_id)) {
				pending[turnId] = now + RUN_REPORT_RETRY_MS;
				continue;
			}
			delete pending[turnId];
			host.store.put(`run-report-retried:${turnId}`, true);
			host.store.run(
				"UPDATE turns SET status = 'running', error = NULL, finished_at = NULL WHERE turn_id = ?",
				turnId,
			);
			const controller = new AbortController();
			host.running.set(turnId, controller);
			host.ctx.waitUntil(
				host.execute(
					scope,
					turnId,
					turn.conversation_id,
					{
						actorId: turn.actor_id,
						actorKind: "user",
						...(turn.tedi_id ? { tediId: turn.tedi_id } : {}),
						modelId: defaultWorkspaceModelId(
							host.configuredModels(),
							host.personChatModelRef(),
						),
						text: started.text,
						runReport: started.runReport,
					},
					controller,
				),
			);
		}
		host.store.put(RUN_REPORT_RETRIES_KEY, pending);
	}

	return {
		reportAgentRun,
		combineBackgroundResults,
		subscribeCommand,
		flushCommandReports,
		readCommandFile,
		reportsRun,
		runReportRetries,
		queueRunReportRetry,
		retryRunReports,
	};
}
