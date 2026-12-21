import { requireOrgId } from "../../org-scope";
import type { BaseContext } from "../../orpc";
import type {
	TediRuntimeEventKind,
	TediRuntimeEventRow,
} from "@tedix/db/queries/tedi-runtime-event-writes";
import { listTediRuntimeEventsForRouter } from "@tedix/db/queries/tedi-runtime-events";

/**
 * Write-time duplicates come from retries and racing writers within one run,
 * so they sit close to the incoming event. Bounding the lookup keeps a miss,
 * the usual case, off the historical log partitions. A duplicate more than
 * this window older than the incoming event is no longer caught.
 */
const RUNTIME_EVENT_DEDUP_WINDOW_MS = 7 * 86_400_000;

/** The `since` bound for duplicates of an event created at `at` (default now). */
export function runtimeEventDedupSince(at?: string): string {
	const atMs = at ? Date.parse(at) : Number.NaN;
	const anchor = Number.isFinite(atMs)
		? Math.min(atMs, Date.now())
		: Date.now();
	return new Date(anchor - RUNTIME_EVENT_DEDUP_WINDOW_MS).toISOString();
}

/** Read the newest canonical event for one run/kind near `at`, without normalizing it. */
export async function findRuntimeEventRow(
	context: BaseContext,
	input: {
		at?: string;
		conversationId?: string;
		kind: TediRuntimeEventKind;
		runId: string;
		tediId: string;
	},
): Promise<TediRuntimeEventRow | null> {
	const rows = await listTediRuntimeEventsForRouter(context.db, {
		organizationId: requireOrgId(context),
		tediId: input.tediId,
		runId: input.runId,
		conversationId: input.conversationId,
		kind: input.kind,
		since: runtimeEventDedupSince(input.at),
		order: "desc",
		limit: 1,
	});
	return rows[0] ?? null;
}
