import type { ActivityPageInput } from "./workspace-rpc";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type {
	ChangeRecordQuery,
	SqlAccountabilityAdapter,
} from "./accountability-adapter";
import type { WorkspaceChangeInput } from "@tedix/api-contract/schemas/workspace-feed";
import { withWorkspaceCoreStore } from "./core-store";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import type { WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import {
	createWorkspaceActivityProjection,
	type WorkspaceActivityProjectionHost,
} from "./workspace-activity-projection";

interface Host extends WorkspaceActivityProjectionHost {
	scheduleAlarm(due: number): Promise<void>;
	readonly ledger: SqlAccountabilityAdapter;
	bindScope(scope: WorkspaceScope): void;
	readonly keepaliveMs: number;

	flushPersonChats(): Promise<void>;
	pushActivity(
		scope: WorkspaceScope,
	): Promise<{ workspaces: number; notified: number; retryAt?: number }>;
	projectAction(scope: WorkspaceScope, record: ChangeRecord): Promise<void>;
	projectEvent(event: WorkspaceChangeInput): Promise<void>;
}

export function createWorkspaceActivity(host: Host) {
	const {
		usageUnpublished,
		publishUsage,
		projectUsage,
		projectEvent,
		recordConversationActivity,
		projectAction,
		missingProjections,
	} = createWorkspaceActivityProjection(host);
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
