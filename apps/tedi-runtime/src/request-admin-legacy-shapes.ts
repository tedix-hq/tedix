/**
 * Read-only census of stored shapes that older runtime code wrote, so each
 * compatibility reader can be deleted once production shows none remain.
 * Returns counts only, never ids or content.
 */
import { runtimeAdmissionPredatesChain } from "@tedix/db/runtime-admission-store/store";
import {
	openSessionEntriesStore,
	sessionEntriesPredateChain,
} from "@tedix/db/session-entries-store/store";
import { readAdminSchedules } from "./request-admin-schedules";
import {
	type LedgerOutboxEntry,
	LEDGER_OUTBOX_PREFIX,
} from "./runtime-event-outbox-queue";
import { DAILY_LOG_FLUSH_BATCH } from "./runtime-memory-daily-log";
import type { RuntimeRequestHost } from "./runtime-request-host";

const PENDING_PUSH = "runtime-admission-artifacts-pending";

export interface RuntimeLegacyShapes {
	/** tedi-15: workspace-reminder schedules without a guestReminder owner. */
	guestRemindersWithoutOwner: number;
	/** tedi-16: facet custody rows that are not path-v2. */
	subAgentRowsNotPathV2: number;
	/** tedi-19: ledger outbox entries persisted without a class. */
	outboxEntriesWithoutClass: number;
	/** tedi-20: daily-log entries still in Agent state. */
	pendingDailyEntries: number;
	/** tedi-20: a pending daily push with an invalid snapshot, missing keys, or too many entries. */
	legacyPendingPush: number;
	/** db-47: admission tables created before the migration chain. */
	runtimeAdmissionPredatesChain: number;
	/** db-48: session entries created before the migration chain. */
	sessionEntriesPredateChain: number;
}

export async function readRuntimeLegacyShapes(
	host: Pick<RuntimeRequestHost, "ctx" | "state" | "listSchedules">,
): Promise<RuntimeLegacyShapes> {
	const storage = host.ctx.storage;
	const guestRemindersWithoutOwner = (await readAdminSchedules(host)).filter(
		(schedule) =>
			schedule.sessionTarget?.startsWith("workspace-reminder:") &&
			!schedule.guestReminder,
	).length;
	const subAgentTable =
		storage.sql
			.exec(
				"SELECT 1 FROM sqlite_master WHERE type='table' AND name='cf_agents_sub_agents'",
			)
			.toArray().length > 0;
	const subAgentRowsNotPathV2 = subAgentTable
		? Number(
				storage.sql
					.exec<{ n: number }>(
						"SELECT count(*) AS n FROM cf_agents_sub_agents WHERE identity_version IS NULL OR identity_version != 'path-v2'",
					)
					.one().n,
			)
		: 0;
	let outboxEntriesWithoutClass = 0;
	let startAfter: string | undefined;
	for (;;) {
		const page = await storage.list<LedgerOutboxEntry>({
			prefix: LEDGER_OUTBOX_PREFIX,
			startAfter,
			limit: 256,
			noCache: true,
		});
		for (const [key, entry] of page) {
			startAfter = key;
			if (!entry.class) outboxEntriesWithoutClass++;
		}
		if (page.size < 256) break;
	}
	const pendingPush = storage.kv.get<{ snapshot?: unknown; keys?: unknown }>(
		PENDING_PUSH,
	);
	return {
		guestRemindersWithoutOwner,
		subAgentRowsNotPathV2,
		outboxEntriesWithoutClass,
		pendingDailyEntries:
			"pendingDailyEntries" in host.state &&
			Array.isArray(host.state.pendingDailyEntries)
				? host.state.pendingDailyEntries.length
				: 0,
		legacyPendingPush:
			pendingPush !== undefined &&
			(!Array.isArray(pendingPush?.snapshot) ||
				!pendingPush.keys ||
				pendingPush.snapshot.length > DAILY_LOG_FLUSH_BATCH)
				? 1
				: 0,
		runtimeAdmissionPredatesChain: runtimeAdmissionPredatesChain(storage)
			? 1
			: 0,
		sessionEntriesPredateChain: sessionEntriesPredateChain(
			openSessionEntriesStore(storage),
		)
			? 1
			: 0,
	};
}
