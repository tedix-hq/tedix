import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead } from "../../core-store/dialect";
import { workAgentSessions as d1Sessions } from "../../schema/work-agent-sessions";
import {
	nullableNumber,
	SCORECARD_READ_CHUNK,
} from "./agent-scorecard-query-support";

/** Whole epoch seconds, read as SQLite `unixepoch` and Postgres `timestamptz` do. */
const epochSeconds = (value: unknown): number | null => {
	if (typeof value !== "string" || !value) return null;
	const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(
		value,
	);
	const ms = Date.parse(zoneless ? `${value.replace(" ", "T")}Z` : value);
	return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

/** The session read the scorecard pairs with one chunk of Attempts. */
export function buildScorecardSessionsQuery(
	db: DbQueryClient,
	orgId: string,
	harness: string,
	sessionKeys: string[],
	workItemIds: string[],
) {
	const sessions = coreTable(db, d1Sessions);
	return db
		.select({
			sessionId: sessions.id,
			workItemId: sessions.workItemId,
			harness: sessions.harness,
			sessionKey: sessions.sessionKey,
			telemetryStartedAt: jsonRead(db, sessions.telemetry, ["startedAt"]),
			model: jsonRead(db, sessions.telemetry, ["model"]),
			inputTokens: jsonRead(
				db,
				sessions.telemetry,
				["usage", "input"],
				"number",
			).mapWith(nullableNumber),
			outputTokens: jsonRead(
				db,
				sessions.telemetry,
				["usage", "output"],
				"number",
			).mapWith(nullableNumber),
			costUsd: jsonRead(
				db,
				sessions.telemetry,
				["estimatedCostUsd"],
				"number",
			).mapWith(nullableNumber),
		})
		.from(sessions)
		.where(
			and(
				eq(sessions.organizationId, orgId),
				sql`${sessions.harness} = ${harness}`,
				anyIds(db, sessions.sessionKey, sessionKeys),
				anyIds(db, sessions.workItemId, workItemIds),
			),
		);
}

/**
 * Look up only candidate sessions using the (organization, harness, session
 * key) index. Work ID alone would scan the organization's sessions per chunk.
 * Returns one read per chunk; `byWork` holds their sessions once they ran.
 */
export function sessionReadsForWork(
	db: DbQueryClient,
	orgId: string,
	attempts: { workItemId: string; externalSessionKey: string | null }[],
) {
	const keysByHarness = new Map<string, Map<string, Set<string>>>();
	for (const { workItemId, externalSessionKey } of attempts) {
		if (!externalSessionKey) continue;
		const separator = externalSessionKey.indexOf(":");
		if (separator < 1) continue;
		const prefix = externalSessionKey.slice(0, separator);
		const harness = prefix === "claude" ? "claude-code" : prefix;
		const key = externalSessionKey.slice(separator + 1);
		const keys = keysByHarness.get(harness) ?? new Map<string, Set<string>>();
		const ids = keys.get(key) ?? new Set<string>();
		ids.add(workItemId);
		keys.set(key, ids);
		keysByHarness.set(harness, keys);
	}
	const byWork = new Map<
		string,
		Awaited<ReturnType<typeof buildScorecardSessionsQuery>>
	>();
	const reads: (() => Promise<void>)[] = [];
	for (const [harness, keys] of keysByHarness) {
		const entries = [...keys];
		for (let at = 0; at < entries.length; at += SCORECARD_READ_CHUNK) {
			const chunk = entries.slice(at, at + SCORECARD_READ_CHUNK);
			reads.push(async () => {
				const sessions = await buildScorecardSessionsQuery(
					db,
					orgId,
					harness,
					chunk.map(([key]) => key),
					[...new Set(chunk.flatMap(([, ids]) => [...ids]))],
				);
				for (const session of sessions) {
					if (!session.workItemId) continue;
					const list = byWork.get(session.workItemId) ?? [];
					list.push(session);
					byWork.set(session.workItemId, list);
				}
			});
		}
	}
	return { reads, byWork };
}

type WorkSessions = ReturnType<typeof sessionReadsForWork>["byWork"];

/** An Attempt records `<harness>:<host session key>`. */
export function sessionsForAttempt(
	byWork: WorkSessions,
	attempt: { workItemId: string; externalSessionKey: string | null },
	window?: { startedAt: string; finishedAt: string },
) {
	const key = attempt.externalSessionKey;
	if (!key) return [];
	const from = window ? epochSeconds(window.startedAt) : null;
	const to = window ? epochSeconds(window.finishedAt) : null;
	return (byWork.get(attempt.workItemId) ?? []).filter((session) => {
		const harness =
			session.harness === "claude-code" ? "claude" : session.harness;
		if (`${harness}:${session.sessionKey}` !== key) return false;
		if (!window) return true;
		const started = epochSeconds(session.telemetryStartedAt);
		return (
			started !== null &&
			from !== null &&
			to !== null &&
			started >= from &&
			started <= to
		);
	});
}
