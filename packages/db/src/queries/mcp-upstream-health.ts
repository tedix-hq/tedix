/**
 * Upstream MCP server health, kept on the app row.
 * The proxy records one outcome per call; the connections API reads a summary.
 * Only timings and a gateway-chosen reason are stored.
 */

import {
	UPSTREAM_HEALTH_WINDOW,
	type UpstreamHealth,
	type UpstreamHealthRecord,
} from "@tedix/api-contract/schemas/upstream-health";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { anyIds } from "../core-store/dialect";
import { apps as schemaApps } from "../schema/apps";

export type UpstreamCallOutcome =
	| { ok: true; latencyMs: number; at: string }
	| { ok: false; latencyMs: number; at: string; reason: string };

/** Plain words for a failed call. Never includes upstream text or arguments. */
export function describeUpstreamFailure(status: number): string {
	if (status === 401 || status === 403)
		return "The server rejected our credentials";
	if (status === 404) return "The server could not find the tool";
	if (status === 408 || status === 504)
		return "The server took too long to answer";
	if (status === 429) return "The server asked us to slow down";
	if (status >= 500) return "The server had an internal error";
	return "The server could not complete the call";
}

export function applyUpstreamCall(
	prev: UpstreamHealthRecord | null | undefined,
	call: UpstreamCallOutcome,
): UpstreamHealthRecord {
	const latenciesMs = [
		...(prev?.latenciesMs ?? []),
		Math.max(0, Math.round(call.latencyMs)),
	].slice(-UPSTREAM_HEALTH_WINDOW);
	return call.ok
		? { ...prev, latenciesMs, lastSuccessAt: call.at, lastCallFailed: false }
		: {
				...prev,
				latenciesMs,
				lastErrorAt: call.at,
				lastError: call.reason,
				lastCallFailed: true,
			};
}

export function summarizeUpstreamHealth(
	record: UpstreamHealthRecord | null | undefined,
): UpstreamHealth {
	const sorted = [...(record?.latenciesMs ?? [])].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	const median = sorted.length
		? sorted.length % 2
			? sorted[mid]!
			: Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
		: null;
	return {
		state: !sorted.length
			? "unknown"
			: record!.lastCallFailed
				? "failing"
				: "healthy",
		lastSuccessAt: record?.lastSuccessAt ?? null,
		lastErrorAt: record?.lastErrorAt ?? null,
		lastError: record?.lastError ?? null,
		medianLatencyMs: median,
		sampleCount: sorted.length,
	};
}

/** Read-modify-write; a concurrent call may drop one sample, which is fine. */
export async function recordUpstreamCall(
	db: DbClient,
	params: { organizationId: string; appId: string; call: UpstreamCallOutcome },
): Promise<void> {
	const apps = coreTable(db, schemaApps);
	const [row] = await db
		.select({ upstreamHealth: apps.upstreamHealth })
		.from(apps)
		.where(
			and(
				eq(apps.id, params.appId),
				eq(apps.organizationId, params.organizationId),
			),
		)
		.limit(1);
	if (!row) return;
	await db
		.update(apps)
		.set({ upstreamHealth: applyUpstreamCall(row.upstreamHealth, params.call) })
		.where(
			and(
				eq(apps.id, params.appId),
				eq(apps.organizationId, params.organizationId),
			),
		);
}

export async function listUpstreamHealthByApp(
	db: DbClient,
	organizationId: string,
	appIds: string[],
): Promise<Map<string, UpstreamHealth>> {
	const result = new Map<string, UpstreamHealth>();
	if (!appIds.length) return result;
	const apps = coreTable(db, schemaApps);
	const rows = await db
		.select({ id: apps.id, upstreamHealth: apps.upstreamHealth })
		.from(apps)
		.where(
			and(eq(apps.organizationId, organizationId), anyIds(db, apps.id, appIds)),
		);
	for (const row of rows)
		if (row.upstreamHealth)
			result.set(row.id, summarizeUpstreamHealth(row.upstreamHealth));
	return result;
}
