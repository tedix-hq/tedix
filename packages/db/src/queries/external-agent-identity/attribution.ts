import { externalAgentAttributions } from "../../schema-pg/core";
import { and, eq, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import {
	type ExternalAgentAttribution,
	externalAgentAttributions as d1ExternalAgentAttributions,
} from "../../schema/external-agent-identity";

export function stableAttributionJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableAttributionJson(item)).join(",")}]`;
	}
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(
				([key, item]) =>
					`${JSON.stringify(key)}:${stableAttributionJson(item)}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

type AttributionKey = Pick<
	ExternalAgentAttribution,
	"organizationId" | "targetType" | "targetId" | "role" | "principalId"
>;

function attributionKeyWhere(
	table: typeof d1ExternalAgentAttributions | typeof externalAgentAttributions,
	key: AttributionKey,
) {
	return and(
		eq(table.organizationId, key.organizationId),
		eq(table.targetType, key.targetType),
		eq(table.targetId, key.targetId),
		eq(table.role, key.role),
		eq(table.principalId, key.principalId),
	);
}

async function readAttribution(
	db: DbClient,
	where: (
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => SQL | undefined,
	includeLogs: boolean,
): Promise<ExternalAgentAttribution | undefined> {
	const read = (
		store: DbQueryClient,
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => {
		return store.select().from(table).where(where(table)).limit(1);
	};
	// Retention copies before deleting, so read core before looking in logs.
	const [core] = await read(db, externalAgentAttributions);
	if (core || !includeLogs) return core;
	const pages = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: store }) =>
			read(store, d1ExternalAgentAttributions),
		),
	);
	return pages.find(([row]) => row)?.[0];
}

export function readExternalAgentAttributionByKey(
	db: DbClient,
	key: AttributionKey,
) {
	return readAttribution(
		db,
		(table) => attributionKeyWhere(table, key),
		key.targetType === "mcp_execution",
	);
}

/**
 * Retention moves a receipt out of core only once it is at least this many
 * days old, and always copies it into a logs partition first.
 */
export const EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS = 7;

const DAY_MS = 86_400_000;

/**
 * Look for an existing MCP receipt before a write. Core is always read. For an
 * occurrence newer than the retention floor no row has been moved, so the logs
 * partitions cannot hold the receipt and are not read.
 */
export async function readExternalAgentMcpAttributionBeforeWrite(
	db: DbClient,
	key: AttributionKey,
	occurredAt: string,
): Promise<ExternalAgentAttribution | undefined> {
	const occurredAtMs = Date.parse(occurredAt);
	const recent =
		Number.isFinite(occurredAtMs) &&
		occurredAtMs >
			Date.now() - (EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS - 1) * DAY_MS;
	return readAttribution(
		db,
		(table) => attributionKeyWhere(table, key),
		!recent,
	);
}

export function readExternalAgentAttributionById(
	db: DbClient,
	organizationId: string,
	id: string,
) {
	return readAttribution(
		db,
		(table) => and(eq(table.organizationId, organizationId), eq(table.id, id)),
		true,
	);
}
