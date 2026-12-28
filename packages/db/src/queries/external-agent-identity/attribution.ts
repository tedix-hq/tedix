import { externalAgentAttributions } from "../../schema-pg/tables/external-agents";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import { findLogArchiveRow } from "../../utils/log-archive";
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
	key: AttributionKey | Pick<ExternalAgentAttribution, "organizationId" | "id">,
	includeLogs: boolean,
): Promise<ExternalAgentAttribution | undefined> {
	const read = (
		store: DbQueryClient,
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => {
		const where =
			"id" in key
				? and(
						eq(table.organizationId, key.organizationId),
						eq(table.id, key.id),
					)
				: attributionKeyWhere(table, key);
		return store.select().from(table).where(where).limit(1);
	};
	// Retention copies before deleting, so read core before looking in logs.
	const [core] = await read(db, externalAgentAttributions);
	if (core || !includeLogs) return core;
	const pages = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: store }) =>
			read(store, d1ExternalAgentAttributions),
		),
	);
	const live = pages.find(([row]) => row)?.[0];
	if (live) return live;
	return findLogArchiveRow<ExternalAgentAttribution>(
		getLogStores(db)?.archives ?? [],
		{ table: "external_agent_attributions", ownerId: key.organizationId },
		(row) =>
			row.organizationId === key.organizationId &&
			("id" in key
				? row.id === key.id
				: row.targetType === key.targetType &&
					row.targetId === key.targetId &&
					row.role === key.role &&
					row.principalId === key.principalId),
		"id" in key
			? { id: { in: [key.id] } }
			: {
					target_type: { in: [key.targetType] },
					target_id: { in: [key.targetId] },
					role: { in: [key.role] },
					principal_id: { in: [key.principalId] },
				},
	);
}

export function readExternalAgentAttributionByKey(
	db: DbClient,
	key: AttributionKey,
) {
	return readAttribution(db, key, key.targetType === "mcp_execution");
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
	return readAttribution(db, key, !recent);
}

export function readExternalAgentAttributionById(
	db: DbClient,
	organizationId: string,
	id: string,
) {
	return readAttribution(db, { organizationId, id }, true);
}
