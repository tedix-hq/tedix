import {
	type TurnRow,
	respondingTediId,
	type ApprovalRow,
	type QueuedMessageRow,
} from "./workspace-chat-rows";
import type { TurnStatus } from "./workspace-rpc";
import {
	WorkspaceChangeActorSchema,
	type WorkspaceChangeInput,
} from "@tedix/api-contract/schemas/workspace-feed";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { withWorkspaceCoreStore } from "./core-store";
import {
	listProjectedWorkspaceActionIds,
	publishWorkspaceAction,
} from "@tedix/db/queries/workspace-feed/action-publication";
import {
	applyOsWorkspaceObjectUsage,
	type OsWorkspaceRunStatusSummary,
	type OsWorkspaceUsageSummary,
} from "@tedix/db/queries/os-workspaces/summaries";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import type { SqlActivityRecords } from "./activity-records";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceStorage } from "./runtime";
import { stepLabel } from "./step-labels";
import type { WireEvent } from "./wire-events";

/** A turn's status as the core's run rollups name it. */
const CORE_RUN_STATUS: Record<TurnStatus, string> = {
	running: "running",
	waiting: "requires_approval",
	finished: "completed",
	failed: "failed",
	cancelled: "canceled",
};

export interface WorkspaceUsage {
	usage: OsWorkspaceUsageSummary;
	runStatus: OsWorkspaceRunStatusSummary;
}

export interface WorkspaceActivityProjectionHost {
	readonly store: WorkspaceStorage;
	readonly activityRecords: SqlActivityRecords;
	readonly env: WorkspaceEnv;
	readonly ctx: DurableObjectState;
	turn(turnId: string): TurnRow | undefined;
	queuedMessage(messageId: string): QueuedMessageRow | undefined;
	projectUsage(scope: WorkspaceScope, counts: WorkspaceUsage): Promise<void>;
}

export function createWorkspaceActivityProjection(
	host: WorkspaceActivityProjectionHost,
) {
	/** Chat counts for the core's workspace summary, in the core's run vocabulary. */
	function usage(): WorkspaceUsage {
		const open =
			"FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE c.archived_at IS NULL";
		const [conversations] = host.store.exec<{ total: number }>(
			"SELECT COUNT(*) AS total FROM conversations WHERE archived_at IS NULL",
		);
		// One message per posted turn and one per finished answer.
		const [turns] = host.store.exec<{
			total: number;
			answered: number | null;
			active: number | null;
		}>(
			`SELECT COUNT(*) AS total, SUM(t.status = 'finished') AS answered, SUM(t.status IN ('running', 'waiting')) AS active ${open}`,
		);
		const [latest] = host.store.exec<{
			turn_id: string;
			status: TurnStatus;
			updated_at: string;
		}>(
			`SELECT t.turn_id, t.status, coalesce(t.finished_at, t.started_at) AS updated_at ${open} ORDER BY updated_at DESC, t.turn_id DESC LIMIT 1`,
		);
		const total = turns?.total ?? 0;
		return {
			usage: {
				conversationCount: conversations?.total ?? 0,
				messageCount: total + (turns?.answered ?? 0),
				runCount: total,
			},
			runStatus: {
				activeRunCount: turns?.active ?? 0,
				latestRun: latest
					? {
							id: latest.turn_id,
							status: CORE_RUN_STATUS[latest.status],
							updatedAt: latest.updated_at,
						}
					: null,
			},
		};
	}

	/** True while the core's workspace summary lacks this object's current counts. */
	function usageUnpublished(): boolean {
		return (
			Boolean(host.store.get<WorkspaceScope>("activity-scope")) &&
			host.store.get<string>("published-usage") !== JSON.stringify(usage())
		);
	}

	async function publishUsage(scope: WorkspaceScope): Promise<void> {
		const counts = usage();
		const encoded = JSON.stringify(counts);
		if (host.store.get<string>("published-usage") === encoded) return;
		await host.projectUsage(scope, counts);
		host.store.put("published-usage", encoded);
	}

	async function projectUsage(
		scope: WorkspaceScope,
		counts: WorkspaceUsage,
	): Promise<void> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			await applyOsWorkspaceObjectUsage(coreQueryDb(host.env), {
				...scope,
				...counts,
				publishedAt: new Date().toISOString(),
			});
		});
	}

	function projectEvent(event: WorkspaceChangeInput): Promise<void> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			return publishWorkspaceAction(coreQueryDb(host.env), event);
		});
	}

	function recordConversationActivity(event: WireEvent): void {
		// Reply progress, model/usage receipts and queue changes stay in chat.
		if (
			[
				"assistant.delta",
				"turn.model",
				"turn.own_key_fallback",
				"turn.usage",
				"turn.retrying",
				"reply.restarted",
				"turn.runner",
				"message.queue_updated",
				"message.queue_removed",
			].includes(event.type)
		)
			return;
		const scope = host.store.get<WorkspaceScope>("activity-scope");
		if (!scope) return;
		const approval =
			"approvalId" in event
				? host.store.exec<ApprovalRow>(
						"SELECT * FROM approvals WHERE approval_id = ?",
						event.approvalId,
					)[0]
				: undefined;
		const turn = event.turnId
			? host.turn(event.turnId)
			: approval
				? host.turn(approval.turn_id)
				: undefined;
		const sender =
			event.type === "message.queued"
				? host.queuedMessage(event.messageId)
				: undefined;
		const actor =
			event.type === "approval.decided"
				? { kind: "user" as const, id: event.by }
				: event.type === "turn.started" && turn
					? { kind: turn.actor_kind, id: turn.actor_id }
					: event.type === "message.queued" && sender
						? { kind: sender.actor_kind, id: sender.actor_id }
						: turn && respondingTediId(turn)
							? { kind: "tedi" as const, id: respondingTediId(turn)! }
							: { kind: "service" as const, id: "workspace_object" };
		host.activityRecords.append({
			...scope,
			kind: "run",
			id: turn?.turn_id ?? event.conversationId,
			revision: 1,
			actor,
			changeRecordId: `workspace-event:${event.seq}`,
			at: event.at,
			summary: {
				// Lets an unread row open the conversation it belongs to.
				conversationId: event.conversationId,
				...(event.type === "turn.finished" && event.runChanges?.quiet
					? { quiet: true as const }
					: {}),
				...(event.type === "reminder.posted" && event.scheduleId
					? { chatScheduleId: event.scheduleId }
					: {}),
				// What kind of change waits for a person, in fixed words; never
				// its title, arguments or content.
				...(event.type === "approval.requested" && !event.automatic && approval
					? {
							description: stepLabel(approval.binding, approval.method).label,
						}
					: {}),
				action: {
					resource:
						event.type === "schedule.registered"
							? "app_schedule"
							: "conversation",
					...(event.type === "schedule.registered"
						? {
								automaticRun: {
									gadgetId: event.gadgetId,
									triggerId: event.triggerId,
								},
							}
						: {}),
					// A change that applies at once is not waiting for anyone, so
					// it must not read as a request to the people here.
					operation:
						event.type === "approval.requested" && event.automatic
							? "approval.automatic"
							: event.type,
					outcome:
						(event.type === "turn.finished" && event.status !== "done") ||
						(event.type === "step.finished" && event.status === "error") ||
						(event.type === "approval.executed" && event.status === "failed")
							? "not_applied"
							: event.type === "approval.decided" && event.decision === "deny"
								? "denied"
								: "applied",
					surface: "workspace_object",
					...(turn ? { traceId: turn.turn_id } : {}),
				},
			},
		});
	}

	async function projectAction(
		scope: WorkspaceScope,
		record: ChangeRecord,
	): Promise<void> {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			if (
				record.actor.organizationId !== scope.organizationId ||
				record.source.surface !== "workspace_object"
			) {
				throw new Error("Workspace action provenance mismatch");
			}
			const actor = WorkspaceChangeActorSchema.parse({
				kind:
					record.actor.kind === "agent" ? "external_agent" : record.actor.kind,
				id: record.actor.id,
			});
			const revisionId = (record.after ?? record.before)?.revisionId;
			await publishWorkspaceAction(coreQueryDb(host.env), {
				...scope,
				kind: "run",
				id: record.id,
				revision: 1,
				actor,
				changeRecordId: record.id,
				at: record.recordedAt,
				summary: {
					action: {
						resource: record.resource,
						operation: record.operation,
						outcome: record.outcome,
						surface: "workspace_object",
						...(record.source.traceId
							? { traceId: record.source.traceId }
							: {}),
						...(revisionId ? { revisionId } : {}),
					},
				},
			});
		});
	}

	async function missingProjections(scope: WorkspaceScope, ids: string[]) {
		const projected = await listProjectedWorkspaceActionIds(
			coreQueryDb(host.env),
			{ ...scope, changeRecordIds: ids },
		);
		return ids.filter((id) => !projected.has(id));
	}

	return {
		usageUnpublished,
		publishUsage,
		projectUsage,
		projectEvent,
		recordConversationActivity,
		projectAction,
		missingProjections,
	};
}
