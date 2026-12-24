import type { SqlActivityRecords } from "./activity-records";
import type { SqlAccountabilityAdapter } from "./accountability-adapter";
import {
	piApprovalKey,
	workspacePiFacet,
	type PiApprovalRegistration,
} from "./workspace-pi-alarm";
import { deletePiCheckpoint, piCheckpointKey } from "./workspace-pi-checkpoint";
import type { createWorkspaceTurnExecution } from "./workspace-turn-execute";
import { withWorkspaceCoreStore } from "./core-store";
import {
	usesWorkspacePiPilot,
	type WorkspaceEnv,
	type WorkspaceScope,
} from "./env";
import type { SqlEventLedger } from "./event-ledger";
import { workspaceLog, type WorkspaceLogFields } from "./log";
import type { WorkspaceStorage } from "./runtime";
import { turnFailure } from "./turn-failure";
import type { createWorkspaceActivity } from "./workspace-activity";
import type { TurnPolicy, WorkspaceCodeRun } from "./workspace-binding-call";
import type { TurnRow } from "./workspace-chat-rows";
import type { createWorkspaceChatSchedules } from "./workspace-chat-schedules";
import type { createWorkspaceConversationWork } from "./workspace-conversation-work";
import type { createWorkspaceMessageQueue } from "./workspace-message-queue";
import type { createWorkspaceOutputProjection } from "./workspace-output-projection";
import type { createWorkspaceOutputTransfers } from "./workspace-output-transfers";
import type { createWorkspaceRunReports } from "./workspace-run-reports";
import {
	hasTurnFacet,
	recoverFacetProgress,
	releaseTurnFacet,
} from "./workspace-turn-facet";
import type { createWorkspaceTurnRecords } from "./workspace-turn-records";

const TURN_IDLE_TIMEOUT_MS = 15 * 60_000;

interface Host {
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	readonly store: WorkspaceStorage;
	readonly events: Pick<SqlEventLedger, "append" | "latestSeq" | "trim">;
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
	readonly transfers: Pick<
		ReturnType<typeof createWorkspaceOutputTransfers>,
		"outputTransfers" | "runOutputTransfer"
	>;
	readonly keepaliveMs: number;
	bindScope(scope: WorkspaceScope): void;
	diagnostics(
		read?: () => Partial<WorkspaceLogFields>,
	): Partial<WorkspaceLogFields>;
	forgetBrowserView(conversationId: string, turnId: string): void;
	forgetTurnConnections(turnId: string): void;
	resumeInterruptedTurn(scope: WorkspaceScope, row: TurnRow): boolean;
	piCheckpoint: ReturnType<typeof createWorkspaceTurnExecution>["piCheckpoint"];
	resumeInterruptedPiTurn(scope: WorkspaceScope, row: TurnRow): boolean;
	saveProgress: ReturnType<typeof createWorkspaceTurnRecords>["saveProgress"];
	showOpenAppDrafts(conversationId: string, turnId: string): void;
	scheduleAlarm(due: number): Promise<void>;
	turn(turnId: string): TurnRow | undefined;
}

export function createWorkspaceAlarm(host: Host) {
	/** Re-run or stop turns the object was holding when it went away. */
	function wake(): void {
		const scope = host.store.get<WorkspaceScope>("activity-scope");
		let interrupted = 0;
		for (const row of host.store.exec<TurnRow>(
			"SELECT * FROM turns WHERE status = 'running'",
		)) {
			interrupted += 1;
			if (scope && host.resumeInterruptedPiTurn(scope, row)) continue;
			if (
				host.piCheckpoint(row.turn_id) ||
				hasTurnFacet(host.ctx, row.turn_id)
			) {
				host.ctx.waitUntil(host.scheduleAlarm(Date.now()));
				continue;
			}
			if (!scope || !host.resumeInterruptedTurn(scope, row))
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
			const pi = host.piCheckpoint(turn.turn_id);
			const pendingReview = host.store.get<PiApprovalRegistration>(
				piApprovalKey(turn.turn_id),
			)?.pending;
			const idle =
				!pendingReview &&
				Date.now() - Date.parse(last?.at ?? turn.started_at) >=
					TURN_IDLE_TIMEOUT_MS;
			const noExecutor = !host.running.has(turn.turn_id);
			const reason =
				pi && idle ? "idle" : noExecutor ? "no_executor" : idle ? "idle" : null;
			if (!reason) continue;
			if (pi && scope && !usesWorkspacePiPilot(host.env, scope)) {
				try {
					await workspacePiFacet(
						host.ctx,
						turn.conversation_id,
					).recoverProjection(turn.turn_id);
					if (host.turn(turn.turn_id)?.status === "running")
						stopTurn(
							turn,
							"The workspace Pi pilot was switched off.",
							"failed",
						);
				} catch (error) {
					workspaceLog.warn("Workspace Pi rollback projection will retry", {
						event: "workspace.pi_rollback_pending",
						error,
					});
					await host.scheduleAlarm(Date.now() + host.keepaliveMs);
				}
				continue;
			}
			if (
				reason === "no_executor" &&
				scope &&
				host.resumeInterruptedPiTurn(scope, turn)
			)
				continue;
			if (hasTurnFacet(host.ctx, turn.turn_id) && reason === "no_executor") {
				await recoverFacetProgress(
					host.ctx,
					turn.turn_id,
					(progress, sequence) =>
						host.saveProgress(
							turn.conversation_id,
							turn.turn_id,
							progress,
							sequence,
						),
				);
				if (host.turn(turn.turn_id)?.status !== "running") continue;
			}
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
					Date.now() + host.keepaliveMs,
				),
			);
			return;
		}
		if (!host.store.get<string[]>("conversation-transfers")?.length)
			host.events.trim();
	}

	async function cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean> {
		host.bindScope(scope);
		const turn = host.turn(turnId);
		if (!turn || turn.status !== "running") return false;
		stopTurn(turn, "cancelled by user", "cancelled", replyThroughSeq);
		return true;
	}

	function failTurn(turnId: string, reason: string) {
		const turn = host.turn(turnId);
		if (turn?.status === "running") stopTurn(turn, reason, "failed");
	}

	function stopTurn(
		turn: TurnRow,
		reason: string,
		status: "failed" | "cancelled",
		replyThroughSeq?: number,
	) {
		host.running.get(turn.turn_id)?.abort(new Error(reason));
		const checkpoint = host.piCheckpoint(turn.turn_id);
		if (checkpoint) {
			deletePiCheckpoint(host.ctx.storage, piCheckpointKey(turn.turn_id));
			host.store.delete(piApprovalKey(turn.turn_id));
			// A disabled pilot must not re-open old inference. New pilot turns
			// abort the former operation before reusing its conversation facet.
			if (usesWorkspacePiPilot(host.env, checkpoint.plan.scope))
				host.ctx.waitUntil(
					Promise.resolve(
						workspacePiFacet(host.ctx, turn.conversation_id).stop(turn.turn_id),
					).catch(() => {}),
				);
		}
		if (hasTurnFacet(host.ctx, turn.turn_id))
			releaseTurnFacet(host.ctx, turn.turn_id);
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
		if (status === "failed") {
			workspaceLog.warn(`Workspace turn was stopped (${turn.turn_id})`, {
				event: "workspace.turn_failed",
				traceId: turn.turn_id,
				reason: turnFailure(reason).errorKind,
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
		host.running.delete(turn.turn_id);
		host.forgetBrowserView(turn.conversation_id, turn.turn_id);
		host.codeRuns.delete(turn.turn_id);
		host.forgetTurnConnections(turn.turn_id);
		host.turnPolicies.delete(turn.turn_id);
		host.store.delete(`turn-checkpoint:${turn.turn_id}`);
		host.store.delete(`approve-all:${turn.turn_id}`);
		for (const wake of host.waiters.get(turn.turn_id) ?? []) wake();
		host.waiters.delete(turn.turn_id);
	}

	return { alarm, cancelTurn, failTurn, wake };
}
