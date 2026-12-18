import { isRecord } from "@tedix/api-contract/utils/is-record";
import { updateProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { BaseContext } from "../../rpc/orpc";
import {
	ingestBatch,
	MAX_EVENTS_PER_BATCH,
	type McpEventIngestOutcome,
} from "./event-ingest";
import { callUpstream, resolveMcpEventsUpstream } from "./mcp-events-upstream";
import { mcpEventSettings, type Subscription } from "./types";

/** Default and minimum delay between polls. */
const MCP_EVENTS_POLL_INTERVAL_MS = 60_000;
/** The longest upstream nextPollMs a poll subscription honors. */
const MCP_EVENTS_MAX_POLL_INTERVAL_MS = 60 * 60_000;
/**
 * SEP-3415 replay bound: a poll resumed from a stale cursor (after an outage or
 * a disabled period) receives at most this much history, never a backlog.
 */
const MCP_EVENTS_POLL_MAX_AGE_MS = 60 * 60_000;
/** hasMore pages drained per maintenance tick, inside the 60 s lease. */
const MAX_POLL_PAGES = 3;

export type McpEventPollResult = Record<McpEventIngestOutcome, number> & {
	/** Events older than the maxAgeMs floor, skipped without a wake. */
	stale: number;
	/** The upstream skipped events (stale cursor, maxAgeMs floor or retention). */
	truncated: boolean;
	/** When this subscription should poll again. */
	nextPollMs: number;
};

/**
 * The upstream's current position, taken when a poll subscription is created.
 * SEP-3415 reads a null cursor as "from now", so without this an event between
 * registration and the first maintenance tick would never be delivered. Events
 * returned here predate the subscription and are not ingested.
 */
export async function initializeMcpEventsPollCursor(
	context: BaseContext,
	row: Subscription,
	token: string,
) {
	const { result, protocolVersion } = await callUpstream(
		await resolveMcpEventsUpstream(context, row, token),
		"events/poll",
		{
			name: row.resourceKey,
			arguments: mcpEventSettings(row).args,
			cursor: null,
			maxEvents: 1,
		},
	);
	return {
		eventCursor:
			typeof result.cursor === "string" && result.cursor.length <= 4096
				? result.cursor
				: null,
		mcpProtocolVersion: protocolVersion,
	};
}

/**
 * SEP-3415 events/poll from the stored cursor. A resumed poll carries
 * maxAgeMs so the upstream starts no earlier than now - maxAgeMs; events older
 * than that floor are skipped here too, in case the upstream ignores it. The
 * cursor advances only after each page is queued, hasMore pages are drained up
 * to a per-tick bound, and a null or absent cursor is stored as null.
 */
export async function pollMcpEvents(
	context: BaseContext,
	row: Subscription,
	token: string,
	expectedLeaseUntil?: string,
): Promise<McpEventPollResult> {
	const upstream = await resolveMcpEventsUpstream(context, row, token);
	const total: McpEventPollResult = {
		queued: 0,
		duplicate: 0,
		rate_limited: 0,
		rejected: 0,
		stale: 0,
		truncated: false,
		nextPollMs: MCP_EVENTS_POLL_INTERVAL_MS,
	};
	let cursor = row.eventCursor ?? null;
	for (let page = 0; page < MAX_POLL_PAGES; page++) {
		const { result, protocolVersion } = await callUpstream(
			upstream,
			"events/poll",
			{
				name: row.resourceKey,
				arguments: mcpEventSettings(row).args,
				cursor,
				...(cursor === null ? {} : { maxAgeMs: MCP_EVENTS_POLL_MAX_AGE_MS }),
				maxEvents: MAX_EVENTS_PER_BATCH,
			},
		);
		if (!Array.isArray(result.events))
			throw new Error("Upstream events/poll returned no events array");
		if (result.events.length > MAX_EVENTS_PER_BATCH)
			throw new Error("Upstream events/poll exceeded the event batch limit");
		if (
			result.cursor !== undefined &&
			result.cursor !== null &&
			(typeof result.cursor !== "string" || result.cursor.length > 4096)
		)
			throw new Error("Upstream events/poll returned an invalid cursor");
		const floor = Date.now() - MCP_EVENTS_POLL_MAX_AGE_MS;
		const fresh = result.events.filter((occurrence) => {
			const at = isRecord(occurrence)
				? Date.parse(String(occurrence.timestamp))
				: Number.NaN;
			return !(Number.isFinite(at) && at < floor);
		});
		total.stale += result.events.length - fresh.length;
		const counts = await ingestBatch(
			context,
			row,
			fresh,
			undefined,
			expectedLeaseUntil,
		);
		for (const key of Object.keys(counts) as McpEventIngestOutcome[])
			total[key] += counts[key];
		if (result.truncated === true) total.truncated = true;
		const previous = cursor;
		cursor = typeof result.cursor === "string" ? result.cursor : null;
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{
				eventCursor: cursor,
				mcpProtocolVersion: protocolVersion,
				...(result.events.length
					? { lastNotificationAt: new Date().toISOString() }
					: {}),
			},
			expectedLeaseUntil,
		);
		const drain =
			result.hasMore === true &&
			result.events.length > 0 &&
			cursor !== null &&
			cursor !== previous;
		if (!drain) {
			const next = Number(result.nextPollMs);
			total.nextPollMs = Number.isFinite(next)
				? Math.min(
						Math.max(next, MCP_EVENTS_POLL_INTERVAL_MS),
						MCP_EVENTS_MAX_POLL_INTERVAL_MS,
					)
				: MCP_EVENTS_POLL_INTERVAL_MS;
			break;
		}
	}
	if (total.truncated)
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{
				lastError:
					"Upstream skipped older events (stale cursor or replay limit); re-read current state if a missed event matters",
			},
			expectedLeaseUntil,
		);
	return total;
}
