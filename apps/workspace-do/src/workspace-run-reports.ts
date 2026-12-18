import type { WorkspaceImageAttachment } from "./attachments";
import {
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_CLAIM_WINDOW_MS,
} from "@tedix/api-contract/schemas/machines";
import { MACHINE_REQUEST_BUSY } from "@tedix/api-contract/schemas/workspace-machine";
import { workLinkKey } from "./conversation-work";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { MachineService } from "./machine";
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
import type { WireEventBody } from "./wire";
import type { TurnRow } from "./workspace-chat-rows";
import type { WorkspaceDO } from "./do";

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
	hasConversation(scope: WorkspaceScope, conversationId: string): boolean;
	assertConversationWritable(conversationId: string): void;
	sendTurn: WorkspaceDO["sendTurn"];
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

	async function subscribeCommand(
		turn: { turnId: string; conversationId: string },
		callId: string,
	) {
		const key = `${COMMAND_SUBSCRIPTION_PREFIX}${callId}`;
		const due = Date.now() + COMMAND_POLL_MS;
		if (!host.store.get(key))
			host.store.put<CommandSubscription>(key, {
				conversationId: turn.conversationId,
				sourceTurnId: turn.turnId,
				callId,
				due,
				expires: Date.now() + COMMAND_SUBSCRIPTION_MS,
			});
		await host.scheduleAlarm(due);
	}

	async function flushCommandReports(scope: WorkspaceScope): Promise<number> {
		const storage = host.ctx.storage.kv;
		let next = Infinity;
		for (const [key, subscription] of storage.list<CommandSubscription>({
			prefix: COMMAND_SUBSCRIPTION_PREFIX,
		})) {
			const { callId, conversationId, sourceTurnId, due, expires } =
				subscription;
			const now = Date.now();
			const source = host.turn(sourceTurnId);
			if (
				now >= expires ||
				source?.actor_kind !== "user" ||
				source.conversation_id !== conversationId ||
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
				const result = await host.machineService().useMachine({
					...scope,
					op: "pollCommandEnded",
					callId,
					conversationId,
					sourceTurnId,
					userId: source.actor_id,
					tediId: source.tedi_id ?? undefined,
				});
				if (
					result.status === "refused" &&
					result.message === MACHINE_REQUEST_BUSY
				) {
					reschedule(now + COMMAND_RETRY_MS);
					continue;
				}
				if (result.status !== "commandEvent") {
					storage.delete(key);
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
					call.callId !== callId
				)
					throw new Error("Machine completion did not match the subscription");
				// A move may have started while the authority check was in flight.
				if (!host.hasConversation(scope, conversationId)) {
					storage.delete(key);
					continue;
				}
				host.assertConversationWritable(conversationId);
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
						text: `The background command on ${call.machine} ${status}.${output ? `\n\n${output}` : ""}`,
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
		return started?.type === "turn.started" && Boolean(started.runReport);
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
		subscribeCommand,
		flushCommandReports,
		reportsRun,
		runReportRetries,
		queueRunReportRetry,
		retryRunReports,
	};
}
