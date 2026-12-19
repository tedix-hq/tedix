import {
	type TurnRow,
	respondingTediId,
	type ApprovalRow,
	type QueuedMessageRow,
} from "./workspace-chat-rows";
import type { ActivityPageInput, TurnStatus } from "./workspace-rpc";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery, SqlAccountabilityAdapter } from "./adapters";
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
import { workspaceLog } from "./log";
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

interface Host {
	readonly store: WorkspaceStorage;
	readonly activityRecords: SqlActivityRecords;
	scheduleAlarm(due: number): Promise<void>;
	readonly env: WorkspaceEnv;
	readonly ledger: SqlAccountabilityAdapter;
	readonly ctx: DurableObjectState;
	turn(turnId: string): TurnRow | undefined;
	bindScope(scope: WorkspaceScope): void;
	readonly keepaliveMs: number;

	flushPersonChats(): Promise<void>;
	queuedMessage(messageId: string): QueuedMessageRow | undefined;
	pushActivity(
		scope: WorkspaceScope,
	): Promise<{ workspaces: number; notified: number; retryAt?: number }>;
	projectAction(scope: WorkspaceScope, record: ChangeRecord): Promise<void>;
	projectEvent(event: WorkspaceChangeInput): Promise<void>;
	projectUsage(scope: WorkspaceScope, counts: WorkspaceUsage): Promise<void>;
}

export function createWorkspaceActivity(host: Host) {
	let activitySerial: Promise<void> = Promise.resolve();

	async function flushActivityPush() {
		const generation = host.store.get<string>("pending-activity-push");
		const scope = host.store.get<WorkspaceScope>("activity-scope");
		if (!generation || !scope) return;
		// A failed or paginated publication must reach the feed before notification.
		if (
			host.activityRecords.list({
				afterSequence: host.store.get<number>("event-activity-sequence") ?? 0,
				limit: 1,
			}).length
		)
			return;
		const started = Date.now();
		const queuedAt =
			host.store.get<number>("activity-push-queued-at") ?? started;
		const throughEventSeq = host.store.get<number>("activity-push-through-seq");
		// Keep a durable retry even if the platform exhausts its alarm retries.
		await host.scheduleAlarm(started + host.keepaliveMs);
		const result = await host.pushActivity(scope);
		if (
			!result.retryAt &&
			host.store.get<string>("pending-activity-push") === generation
		)
			host.store.delete("pending-activity-push");
		workspaceLog.info("Workspace activity push checked", {
			event: "workspace.activity_push_checked",
			durationMs: Date.now() - started,
			queuedAt,
			lagMs: Date.now() - queuedAt,
			latestSeq: throughEventSeq,
			...scope,
			...result,
		});
	}

	async function pushActivity(scope: WorkspaceScope) {
		const api = host.env.API_SERVICE as unknown as {
			pushWorkspaceActivity(scope: WorkspaceScope): Promise<{
				workspaces: number;
				notified: number;
				retryAt?: number;
			}>;
		};
		return api.pushWorkspaceActivity(scope);
	}

	function serializeActivity<T>(operation: () => Promise<T>): Promise<T> {
		const next = activitySerial.then(operation);
		activitySerial = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	function flushActivity(): Promise<void> {
		return serializeActivity(async () => {
			await host.flushPersonChats();
			const scope = host.store.get<WorkspaceScope>("activity-scope");
			if (!scope) return;
			const records = await host.ledger.list({
				afterSequence: host.store.get<number>("activity-sequence") ?? 0,
				limit: 100,
			});
			for (const record of records) {
				await host.projectAction(scope, record);
				host.store.put("activity-sequence", record.sequence);
			}
			for (const record of host.activityRecords.list({
				afterSequence: host.store.get<number>("event-activity-sequence") ?? 0,
			})) {
				await host.projectEvent(record.event);
				host.store.put("event-activity-sequence", record.sequence);
			}
			await publishUsage(scope);
		}).catch((error) => {
			console.error("Workspace activity queued for retry", error);
		});
	}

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
				"turn.usage",
				"turn.retrying",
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

	/** Bounded repair from durable source records, independent of the delivery checkpoint. */
	async function replayActivity(
		scope: WorkspaceScope,
		input: ActivityPageInput = {},
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			return serializeActivity(async () => {
				// A replay also rebuilds the core's chat counts for this workspace.
				host.store.delete("published-usage");
				await publishUsage(scope);
				if (input.source === "merged") {
					const page = await mergedActivityPage(input);
					for (const item of page.items) {
						if (item.stream === "actions")
							await host.projectAction(scope, item.record);
						else await host.projectEvent(item.record.event);
					}
					return {
						published: page.items.length,
						lastSequence: 0,
						cursor: page.cursor,
					};
				}
				if (input.source === "events") {
					const records = host.activityRecords.list(input);
					for (const record of records) await host.projectEvent(record.event);
					return {
						published: records.length,
						lastSequence: records.at(-1)?.sequence ?? input.afterSequence ?? 0,
					};
				}
				const records = await host.ledger.list(input);
				for (const record of records) await host.projectAction(scope, record);
				return {
					published: records.length,
					lastSequence: records.at(-1)?.sequence ?? input.afterSequence ?? 0,
				};
			});
		});
	}

	/**
	 * One bounded page across both streams, ordered by recorded time, then
	 * stream, then sequence. Ids come from the stored records, so a rebuild
	 * after restore republishes the same rows.
	 */
	async function mergedActivityPage(input: ActivityPageInput) {
		const limit = Math.min(Math.max(input.limit ?? 100, 1), 1_000);
		const cursor = input.cursor ?? { actions: 0, events: 0 };
		const actions = (
			await host.ledger.list({ afterSequence: cursor.actions, limit })
		).map((record) => ({
			stream: "actions" as const,
			at: record.recordedAt,
			sequence: record.sequence,
			record,
		}));
		const events = host.activityRecords
			.list({ afterSequence: cursor.events, limit })
			.map((record) => ({
				stream: "events" as const,
				at: record.event.at,
				sequence: record.sequence,
				record,
			}));
		const items = [...actions, ...events]
			.sort(
				(a, b) =>
					Date.parse(a.at) - Date.parse(b.at) ||
					(a.stream === b.stream ? 0 : a.stream === "actions" ? -1 : 1) ||
					a.sequence - b.sequence,
			)
			.slice(0, limit);
		const next = { ...cursor };
		for (const item of items) next[item.stream] = item.sequence;
		return { items, cursor: next };
	}

	async function missingProjections(scope: WorkspaceScope, ids: string[]) {
		const projected = await listProjectedWorkspaceActionIds(
			coreQueryDb(host.env),
			{ ...scope, changeRecordIds: ids },
		);
		return ids.filter((id) => !projected.has(id));
	}

	async function reconcileActivity(
		scope: WorkspaceScope,
		input: ActivityPageInput = {},
	) {
		return withWorkspaceCoreStore(host.env, host.ctx, async () => {
			host.bindScope(scope);
			if (input.source === "merged") {
				const page = await mergedActivityPage(input);
				const missing = await missingProjections(
					scope,
					page.items.map((item) =>
						item.stream === "actions"
							? item.record.id
							: item.record.event.changeRecordId,
					),
				);
				return {
					checked: page.items.length,
					missing,
					lastSequence: 0,
					cursor: page.cursor,
					coverage: "recorded_activity" as const,
				};
			}
			const records =
				input.source === "events"
					? host.activityRecords.list(input).map((record) => ({
							sequence: record.sequence,
							id: record.event.changeRecordId,
						}))
					: await host.ledger.list(input);
			const missing = await missingProjections(
				scope,
				records.map((record) => record.id),
			);
			return {
				checked: records.length,
				missing,
				lastSequence: records.at(-1)?.sequence ?? input.afterSequence ?? 0,
				coverage:
					input.source === "events"
						? ("recorded_workspace_events" as const)
						: ("recorded_binding_actions" as const),
			};
		});
	}

	async function exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		const limit = Math.min(Math.max(query.limit, 1), 200);
		// Both queries execute synchronously before yielding, so the count and page agree.
		const pending = readChangeRecords(scope, {
			...query,
			limit: limit + 1,
		});
		const count = host.ledger.countRange(query.from, query.until);
		const records = await pending;
		const page = records.slice(0, limit);
		return {
			workspaceId: scope.workspaceId,
			from: query.from,
			until: query.until,
			exportedAt: new Date().toISOString(),
			count,
			records: page.map((record) => ({ ...record })),
			nextAfterSequence: records.length > limit ? page.at(-1)!.sequence : null,
		};
	}

	/** The accountability ledger: one record per binding call. */
	function readChangeRecords(
		scope: WorkspaceScope,
		query: ChangeRecordQuery = {},
	): Promise<ChangeRecord[]> {
		host.bindScope(scope);
		return host.ledger.list(query);
	}
	return {
		flushActivityPush,
		pushActivity,
		serializeActivity,
		flushActivity,
		usageUnpublished,
		projectUsage,
		projectEvent,
		recordConversationActivity,
		projectAction,
		replayActivity,
		reconcileActivity,
		exportChangeRecords,
		readChangeRecords,
	};
}
