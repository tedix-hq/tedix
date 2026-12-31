import type { SqlActivityRecords } from "./activity-records";
import type { SqlAccountabilityAdapter } from "./accountability-adapter";
import type { StagedChanges } from "./staged-change-store";
import {
	facetDeadline,
	PI_WAKE_RETRY_MS,
	piApprovalKey,
	workspacePiFacet,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";
import {
	deletePiCheckpoint,
	hasPiCheckpoint,
	piCheckpointKey,
	UnreadablePiCheckpointError,
} from "./workspace-pi-checkpoint";
import { withdrawChatApprovals } from "./workspace-conversations";
import { withWorkspaceCoreStore } from "./core-store";
import { type WorkspaceEnv, type WorkspaceScope } from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import {
	turnFailure,
	turnFailureReason,
	type TurnRetryFailure,
} from "./turn-failure";
import type { createWorkspaceActivity } from "./workspace-activity";
import type { TurnPolicy, WorkspaceCodeRun } from "./workspace-binding-call";
import type { WorkspaceGoals } from "./workspace-goal";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import type { createWorkspaceConversationWork } from "./workspace-conversation-work";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import type { createWorkspaceOutputTransfers } from "./workspace-output-transfers";
import type { createWorkspaceRunReports } from "./workspace-run-reports";
import type { createTediApprovalAnswers } from "./workspace-tedi-approval-answers";

const TURN_IDLE_TIMEOUT_MS = 15 * 60_000;

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly goals: Pick<WorkspaceGoals, "read" | "end">;
	readonly store: WorkspaceStorage;
	readonly events: Pick<
		SqlEventLedger,
		"append" | "latestSeq" | "tediApprovalIds" | "trim"
	>;
	readonly running: Map<string, AbortController>;
	readonly codeRuns: Map<string, WorkspaceCodeRun>;
	readonly turnPolicies: Map<string, TurnPolicy>;
	readonly waiters: Map<string, Array<() => void>>;
	readonly activity: Pick<
		ReturnType<typeof createWorkspaceActivity>,
		"flushActivity" | "flushActivityPush" | "usageUnpublished"
	>;
	readonly activityRecords: Pick<SqlActivityRecords, "list">;
	readonly chatSchedules: Pick<
		ReturnType<typeof createWorkspaceChatSchedules>,
		"deliverChatSchedules"
	>;
	readonly conversationWork: Pick<
		ReturnType<typeof createWorkspaceConversationWork>,
		"flushConversationWork"
	>;
	readonly ledger: Pick<SqlAccountabilityAdapter, "list">;
	readonly projection: Pick<
		ReturnType<typeof createWorkspaceOutputProjection>,
		"serializePublish" | "flushOutputProjections" | "pendingOutputProjections"
	>;
	readonly queue: Pick<
		ReturnType<typeof createWorkspaceMessageQueue>,
		"startQueuedMessage" | "queuedMessages" | "returnQueuedMessage"
	>;
	readonly runReports: Pick<
		ReturnType<typeof createWorkspaceRunReports>,
		"retryRunReports" | "runReportRetries" | "flushCommandReports"
	>;
	readonly tediApprovalAnswers: Pick<
		ReturnType<typeof createTediApprovalAnswers>,
		"flush"
	>;
	readonly transfers: Pick<
		ReturnType<typeof createWorkspaceOutputTransfers>,
		"outputTransfers" | "runOutputTransfer"
	>;
	readonly staged: Pick<StagedChanges, "get">;
	readonly keepaliveMs: number;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(
		read?: () => Partial<WorkspaceLogFields>,
	): Partial<WorkspaceLogFields>;
	forgetBrowserView(conversationId: string, turnId: string): void;
	forgetTurnConnections(turnId: string): void;
	resumeInterruptedPiTurn(scope: WorkspaceScope, row: TurnRow): boolean;
	runningTurnIn(conversationId: string): TurnRow | undefined;
	showOpenAppDrafts(conversationId: string, turnId: string): void;
	scheduleAlarm(due: number): Promise<void>;
	stopRunnerCall(turnId: string): void;
	turn(turnId: string): TurnRow | undefined;
}

export function createWorkspaceAlarm(host: Host) {
	const hasSavedTurn = (turnId: string) =>
		hasPiCheckpoint(host.ctx.storage, piCheckpointKey(turnId));

	/** Whether the turn was seen to: it goes on, or its lost progress ended it. */
	function resumed(scope: WorkspaceScope, turn: TurnRow): boolean {
		try {
			return host.resumeInterruptedPiTurn(scope, turn);
		} catch (error) {
			if (!(error instanceof UnreadablePiCheckpointError)) throw error;
			stopTurn(turn, error.message, "failed");
			return true;
		}
	}

	/** Re-run or stop turns the object was holding when it went away. */
	function wake(): void {
		const scope = host.store.get<WorkspaceScope>("activity-scope");
		let interrupted = 0;
		for (const row of host.store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			interrupted += 1;
			if (scope && resumed(scope, row)) continue;
			if (hasSavedTurn(row.turn_id)) {
				host.ctx.waitUntil(host.scheduleAlarm(Date.now()));
				continue;
			}
			stopTurn(row, "interrupted", "failed");
		}
		// Repeated wakes with sockets attached and no line after them mean the
		// object is being reset rather than hibernated.
		workspaceLog.info("Workspace object woke", {
			event: "workspace.woke",
			...host.diagnostics(() => ({ latestSeq: host.events.latestSeq() })),
			interrupted,
		});
	}

	async function alarm(alarmInfo?: AlarmInvocationInfo) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			try {
				await runAlarm();
			} catch (error) {
				workspaceLog.error("Workspace alarm failed; the runtime retries it", {
					event: "workspace.alarm_failed",
					error,
					retryCount: alarmInfo?.retryCount ?? 0,
					...host.diagnostics(),
				});
				throw error;
			}
		});
	}

	async function runAlarm() {
		const scope = host.store.get<WorkspaceScope>("activity-scope");
		for (const turn of host.store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			const [last] = host.store.exec<{ at: string | null }>(
				"SELECT max(at) AS at FROM events WHERE turn_id = ?",
				turn.turn_id,
			);
			const pi = hasSavedTurn(turn.turn_id);
			const review = host.store.get<PiApprovalRegistration>(
				piApprovalKey(turn.turn_id),
			);
			const idle =
				!review?.pending &&
				Date.now() -
					Math.max(
						Date.parse(last?.at ?? turn.started_at),
						review?.resumedAt ?? 0,
					) >=
					TURN_IDLE_TIMEOUT_MS;
			const noExecutor = !host.running.has(turn.turn_id);
			const reason =
				pi && idle ? "idle" : noExecutor ? "no_executor" : idle ? "idle" : null;
			if (!reason) continue;
			if (reason === "no_executor" && scope && resumed(scope, turn)) continue;
			workspaceLog.warn("Workspace alarm stopped a turn", {
				event: "workspace.turn_stopped",
				reason,
				...host.diagnostics(),
			});
			stopTurn(
				turn,
				reason === "idle"
					? "Stopped: no progress for 15 minutes."
					: "Stopped: no live executor for this turn.",
				"failed",
			);
		}
		// A turn that failed or was cut off left its unread messages behind.
		if (scope)
			for (const row of host.store.exec<{ conversation_id: string }>(
				"SELECT DISTINCT conversation_id FROM queued_messages WHERE status IN ('queued', 'next')",
			))
				await host.queue.startQueuedMessage(scope, row.conversation_id);
		if (scope) await host.chatSchedules.deliverChatSchedules(scope);
		if (scope) host.runReports.retryRunReports(scope);
		const nextCommandReport = scope
			? await host.runReports.flushCommandReports(scope)
			: Infinity;
		const nextApprovalAnswer = scope
			? await host.tediApprovalAnswers.flush(scope)
			: Infinity;
		const pendingWorkReports =
			scope &&
			(await host.conversationWork
				.flushConversationWork(scope)
				.catch((error: unknown) => {
					workspaceLog.warn("Work updates are still queued", {
						event: "workspace.work_updates_pending",
						error,
						...host.diagnostics(),
					});
					return true;
				}));
		for (const [outputId, pending] of Object.entries(
			host.transfers.outputTransfers(),
		)) {
			try {
				await host.transfers.runOutputTransfer(outputId, pending);
			} catch (error) {
				console.error("Workspace output transfer pending", error);
			}
		}
		await host.projection.serializePublish(() =>
			host.projection.flushOutputProjections(),
		);
		await host.activity.flushActivity();
		await host.activity.flushActivityPush();
		const nextReportRetry = Math.min(
			...Object.values(host.runReports.runReportRetries()),
		);
		if (
			pendingWorkReports ||
			Number.isFinite(nextCommandReport) ||
			Number.isFinite(nextReportRetry) ||
			host.store.get<string>("pending-activity-push") ||
			host.running.size > 0 ||
			Object.keys(host.transfers.outputTransfers()).length > 0 ||
			Object.keys(host.projection.pendingOutputProjections()).length > 0 ||
			(
				await host.ledger.list({
					afterSequence: host.store.get<number>("activity-sequence") ?? 0,
					limit: 1,
				})
			).length > 0 ||
			host.activityRecords.list({
				afterSequence: host.store.get<number>("event-activity-sequence") ?? 0,
				limit: 1,
			}).length > 0 ||
			host.activity.usageUnpublished()
		) {
			await host.scheduleAlarm(
				Math.min(
					nextCommandReport,
					nextReportRetry,
					nextApprovalAnswer,
					Date.now() +
						(host.running.size > 0 ? PI_WAKE_RETRY_MS : host.keepaliveMs),
				),
			);
			return;
		}
		if (!host.store.get<string[]>("conversation-transfers")?.length)
			host.events.trim();
		// A person may take days to answer, so an idle workspace sleeps until then.
		if (Number.isFinite(nextApprovalAnswer))
			await host.scheduleAlarm(nextApprovalAnswer);
	}

	async function cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean> {
		host.bindScope(scope);
		let turn = host.turn(turnId);
		if (!turn) return false;
		if (turn.status !== "running") {
			// Stop pressed as a goal turn ended: end the goal and what it started.
			const conversationId = turn.conversation_id;
			if (host.goals.read(conversationId)?.lastTurnId !== turnId) return false;
			const next = host.runningTurnIn(conversationId);
			host.goals.end(conversationId, next?.turn_id ?? turnId, "stopped");
			if (!next) return true;
			turn = next;
		}
		withdrawPausedCalls(turn);
		stopTurn(turn, "cancelled by user", "cancelled", replyThroughSeq);
		withdrawChatApprovals(
			host,
			scope.organizationId,
			turn.conversation_id,
			turn.turn_id,
		);
		return true;
	}

	/** A call that waits for a yes belongs to the reply; staged changes stay. */
	function withdrawPausedCalls(turn: TurnRow) {
		const at = new Date().toISOString();
		for (const { approval_id: approvalId } of host.store.exec<{
			approval_id: string;
		}>(
			"SELECT approval_id FROM approvals WHERE turn_id = ? AND status = 'pending'",
			turn.turn_id,
		)) {
			if (host.staged.get(approvalId)) continue;
			host.store.run(
				"UPDATE approvals SET status = 'denied', decided_by = 'stopped', decided_at = ? WHERE approval_id = ? AND status = 'pending'",
				at,
				approvalId,
			);
			host.store.delete(`approval-wait:${approvalId}`);
			host.events.append(turn.conversation_id, {
				type: "approval.decided",
				approvalId,
				decision: "deny",
				by: "stopped",
				at,
				withdrawn: true,
			});
		}
	}

	function failTurn(turnId: string, reason: unknown) {
		const turn = host.turn(turnId);
		if (turn?.status === "running")
			stopTurn(
				turn,
				reason instanceof Error ? reason.message : String(reason),
				"failed",
				undefined,
				reason,
			);
	}

	/**
	 * The chat's own object can no longer read the turn it worked on. That turn
	 * ends here, unless it ended before; then only its wake was left. A turn that
	 * is still being prepared has nothing saved yet and goes on.
	 */
	async function endUnreadableTurn(conversationId: string) {
		const turn = host.runningTurnIn(conversationId);
		if (turn && hasSavedTurn(turn.turn_id)) {
			failTurn(turn.turn_id, new UnreadablePiCheckpointError());
			// What the person sent meanwhile starts the next turn.
			await host.scheduleAlarm(Date.now());
		}
		if (!host.runningTurnIn(conversationId))
			host.ctx.storage.kv.delete(facetDeadline + conversationId);
	}

	function stopTurn(
		turn: TurnRow,
		reason: string,
		status: "failed" | "cancelled",
		replyThroughSeq?: number,
		failure: unknown = reason,
	) {
		host.running.get(turn.turn_id)?.abort(new Error(reason));
		host.stopRunnerCall(turn.turn_id);
		if (hasSavedTurn(turn.turn_id)) {
			deletePiCheckpoint(host.ctx.storage, piCheckpointKey(turn.turn_id));
			host.store.delete(piApprovalKey(turn.turn_id));
			// A new turn aborts the former operation before reusing the facet.
			host.ctx.waitUntil(
				Promise.resolve(
					workspacePiFacet(host.ctx, turn.conversation_id).stop(turn.turn_id),
				).catch(() => {}),
			);
		}
		const now = new Date().toISOString();
		host.store.run(
			"UPDATE turns SET status = ?, error = ?, finished_at = ? WHERE turn_id = ? AND status = 'running'",
			status,
			reason,
			now,
			turn.turn_id,
		);
		// Stop also takes back what the agent has not read; the chat puts the
		// text back for the person. A failed turn leaves it for the next turn.
		if (status === "cancelled")
			for (const message of host.queue.queuedMessages(turn.conversation_id))
				host.queue.returnQueuedMessage(message);
		host.showOpenAppDrafts(turn.conversation_id, turn.turn_id);
		if (status === "cancelled")
			host.goals.end(turn.conversation_id, turn.turn_id, "stopped");
		if (status === "failed") {
			const retry = host.store.get<TurnRetryFailure>(
				`turn-retry-reason:${turn.turn_id}`,
			);
			const [last] = host.store.exec<{ seq: number | null }>(
				"SELECT max(seq) AS seq FROM events WHERE turn_id = ?",
				turn.turn_id,
			);
			// A recovered facet may be stuck somewhere else now. Only attribute
			// the stop to the retry when that turn has made no newer progress.
			const retryStillCurrent = retry && retry.eventSeq === (last?.seq ?? 0);
			workspaceLog.warn(`Workspace turn was stopped (${turn.turn_id})`, {
				event: "workspace.turn_failed",
				traceId: turn.turn_id,
				reason:
					failure === reason && retryStillCurrent
						? retry.reason
						: turnFailureReason(failure),
				...host.diagnostics(),
			});
		}
		host.events.append(turn.conversation_id, {
			type: "turn.finished",
			turnId: turn.turn_id,
			status: status === "failed" ? "error" : "cancelled",
			...(status === "failed" ? turnFailure(reason) : { error: reason }),
			...(replyThroughSeq !== undefined ? { replyThroughSeq } : {}),
			durationMs: Math.max(0, Date.parse(now) - Date.parse(turn.started_at)),
		});
		if (status === "failed")
			host.goals.end(
				turn.conversation_id,
				turn.turn_id,
				"failed",
				turnFailure(reason).error,
			);
		host.store.delete(`turn-retry-reason:${turn.turn_id}`);
		host.running.delete(turn.turn_id);
		host.forgetBrowserView(turn.conversation_id, turn.turn_id);
		host.codeRuns.delete(turn.turn_id);
		host.forgetTurnConnections(turn.turn_id);
		host.turnPolicies.delete(turn.turn_id);
		host.store.delete(`approve-all:${turn.turn_id}`);
		for (const wake of host.waiters.get(turn.turn_id) ?? []) wake();
		host.waiters.delete(turn.turn_id);
	}

	return { alarm, cancelTurn, endUnreadableTurn, failTurn, wake };
}
