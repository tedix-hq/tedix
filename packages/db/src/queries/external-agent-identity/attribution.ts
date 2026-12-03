import { jsonParameter } from "../../core-store/dialect";
import { coreTable } from "../../core-store/client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gte, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { getLogStores, type DbClient } from "../../client";
import {
	type ExternalAgentAttribution,
	externalAgentAttributions as d1ExternalAgentAttributions,
	externalAgentPrincipals as d1ExternalAgentPrincipals,
	externalAgentSessions as d1ExternalAgentSessions,
} from "../../schema/external-agent-identity";
import { logCoreMcpAttributionKeys, logPartition } from "../../schema/logs-db";
import { ExternalAgentIdentityError } from "./principals";
import { diagnoseMutableSession } from "./session-state";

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
	table: typeof d1ExternalAgentAttributions,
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
	where: (table: typeof d1ExternalAgentAttributions) => SQL | undefined,
	includeLogs: boolean,
): Promise<ExternalAgentAttribution | undefined> {
	const read = (store: DbClient) => {
		const table = coreTable(store, d1ExternalAgentAttributions);
		return store.select().from(table).where(where(table)).limit(1);
	};
	// Retention copies before deleting, so read core before looking in logs.
	const [core] = await read(db);
	if (core || !includeLogs) return core;
	const pages = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: store }) => read(store)),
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

export function requireMcpAttributionLogs(db: DbClient): DbClient {
	const logs = getLogStores(db)?.logs;
	if (!logs) throw new Error("MCP attribution pilot requires LOGS_DB");
	return logs;
}

/**
 * Reserve a core-bound key on the active logs primary. The direct insert
 * checks this fence in its own statement, while this statement checks for a
 * direct receipt. A reservation is never returned as execution evidence.
 */
export async function reserveCoreMcpAttributionKey(
	logs: DbClient,
	key: AttributionKey,
): Promise<boolean> {
	const keys = logCoreMcpAttributionKeys;
	const receipt = d1ExternalAgentAttributions;
	const [reserved] = await logs
		.insert(keys)
		.select(
			logs
				.select({
					organizationId: sql<string>`${key.organizationId}`.as(
						"organization_id",
					),
					principalId: sql<string>`${key.principalId}`.as("principal_id"),
					targetId: sql<string>`${key.targetId}`.as("target_id"),
				})
				.from(logPartition)
				.where(
					and(
						eq(logPartition.state, "active"),
						sql`NOT EXISTS (SELECT 1 FROM ${receipt} WHERE ${attributionKeyWhere(receipt, key)})`,
					),
				),
		)
		.onConflictDoUpdate({
			target: [keys.organizationId, keys.principalId, keys.targetId],
			set: { targetId: sql`excluded.target_id` },
		})
		.returning({ targetId: keys.targetId });
	return reserved !== undefined;
}

export async function insertMcpAttributionInLogs(
	logs: DbClient,
	row: ExternalAgentAttribution,
): Promise<ExternalAgentAttribution | undefined> {
	const keys = logCoreMcpAttributionKeys;
	const table = d1ExternalAgentAttributions;
	const inserted = await logs
		.insert(table)
		.select(
			logs
				.select({
					id: sql<string>`${row.id}`.as("id"),
					organizationId: sql<string>`${row.organizationId}`.as(
						"organization_id",
					),
					principalId: sql<string>`${row.principalId}`.as("principal_id"),
					sessionId: sql<string>`${row.sessionId}`.as("session_id"),
					targetType: sql<"mcp_execution">`'mcp_execution'`.as("target_type"),
					targetId: sql<string>`${row.targetId}`.as("target_id"),
					role: sql<"executor">`'executor'`.as("role"),
					workItemId: sql<null>`NULL`.as("work_item_id"),
					metadata: sql<
						Record<string, JsonValue>
					>`${jsonParameter(logs, row.metadata)}`.as("metadata"),
					occurredAt: sql<string>`${row.occurredAt}`.as("occurred_at"),
				})
				.from(logPartition)
				.where(
					and(
						eq(logPartition.state, "active"),
						sql`NOT EXISTS (
				SELECT 1 FROM ${keys}
				WHERE ${keys.organizationId} = ${row.organizationId}
					AND ${keys.principalId} = ${row.principalId}
					AND ${keys.targetId} = ${row.targetId}
			)`,
					),
				),
		)
		.onConflictDoNothing()
		.returning();
	return inserted[0];
}

export async function recordExternalAgentAttribution(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		principalId: string;
		sessionId: string;
		targetType:
			| "work_item_attempt"
			| "work_item_event"
			| "mcp_execution"
			| "commit";
		targetId: string;
		role: "executor";
		workItemId?: string;
		metadata?: Record<string, JsonValue>;
		certificationSource?: "mcp_gateway" | "work_item_attempt";
		occurredAt: string;
		/** Allow an ended immutable session when the event occurred during it. */
		allowHistoricalSession?: boolean;
		/**
		 * Accept an existing attribution for the same (target, principal) key
		 * when it was written by the SAME session, even if it is bound to a
		 * different work item. A commit's executor attribution is one row; a
		 * multi-item commit (several `Work-Item:` trailers) shares it — the
		 * per-item tie lives on each work item's release metadata. Cross-session
		 * conflicts still throw.
		 */
		sharedTargetOk?: boolean;
	},
	routeMcpToLogs = false,
): Promise<ExternalAgentAttribution> {
	const externalAgentAttributions = coreTable(db, d1ExternalAgentAttributions);
	const externalAgentPrincipals = coreTable(db, d1ExternalAgentPrincipals);
	const externalAgentSessions = coreTable(db, d1ExternalAgentSessions);
	const {
		provenanceCertification: _untrustedCertification,
		...providedMetadata
	} = input.metadata ?? {};
	const metadata = input.certificationSource
		? {
				...providedMetadata,
				provenanceCertification: {
					source: input.certificationSource,
					verifier: "tedix",
				},
			}
		: providedMetadata;
	const workItemId = input.workItemId ?? null;
	const activeSession = alias(externalAgentSessions, "active_session");
	const activePrincipal = alias(externalAgentPrincipals, "active_principal");
	const historical = input.allowHistoricalSession ? 1 : 0;
	let existing =
		input.targetType === "mcp_execution"
			? await readExternalAgentAttributionByKey(db, input)
			: undefined;
	const authorized = db
		.select({
			id: sql<string>`${input.id}`.as("id"),
			organizationId: sql<string>`${input.organizationId}`.as(
				"organization_id",
			),
			principalId: sql<string>`${input.principalId}`.as("principal_id"),
			sessionId: sql<string>`${input.sessionId}`.as("session_id"),
			targetType: sql<typeof input.targetType>`${input.targetType}`.as(
				"target_type",
			),
			targetId: sql<string>`${input.targetId}`.as("target_id"),
			role: sql<typeof input.role>`${input.role}`.as("role"),
			workItemId: sql<string | null>`${workItemId}`.as("work_item_id"),
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonParameter(db, metadata)}`.as("metadata"),
			occurredAt: sql<string>`${input.occurredAt}`.as("occurred_at"),
		})
		.from(activeSession)
		.innerJoin(
			activePrincipal,
			and(
				eq(activePrincipal.organizationId, activeSession.organizationId),
				eq(activePrincipal.id, activeSession.principalId),
			),
		)
		.where(
			and(
				eq(activeSession.organizationId, input.organizationId),
				eq(activeSession.principalId, input.principalId),
				eq(activeSession.id, input.sessionId),
				lte(activeSession.startedAt, input.occurredAt),
				// A historical acceptance may attribute an event that happened AFTER the
				// session ended. The bound below only constrains parties who report their
				// true clock: for a commit, occurredAt is the git committer date, which
				// the committer sets (GIT_COMMITTER_DATE). It therefore taxed honest
				// agents and stopped nobody — the dominant cause of human overrides was
				// an agent whose session ended (or whose lease the reaper reclaimed)
				// before CI validated its already-pushed commits.
				or(
					sql`${historical} = 1`,
					isNull(activeSession.endedAt),
					gte(activeSession.endedAt, input.occurredAt),
				),
				// The session's own ended/active state is forgivable; a REVOKED principal
				// is not. allowHistoricalSession used to bypass both, which meant
				// disabling a principal did not stop its pending attributions:
				// setExternalAgentPrincipalStatus bulk-ends that principal's sessions
				// (principals.ts, the non-active branch), so every one of
				// them became "historical" and sailed through this predicate.
				eq(activePrincipal.status, "active"),
				or(sql`${historical} = 1`, eq(activeSession.status, "active")),
			),
		);
	if (!existing) {
		let coreAllowed = true;
		if (input.targetType === "mcp_execution" && routeMcpToLogs) {
			if (!(await authorized.limit(1))[0])
				return diagnoseMutableSession(db, input);
			coreAllowed = await reserveCoreMcpAttributionKey(
				requireMcpAttributionLogs(db),
				input,
			);
		}
		if (coreAllowed) {
			const [inserted] = await db
				.insert(externalAgentAttributions)
				.select(authorized)
				.onConflictDoNothing()
				.returning();
			if (inserted) return inserted;
		}
		existing = await readExternalAgentAttributionByKey(db, input);
		if (!coreAllowed && !existing) {
			throw new Error(
				"MCP attribution routing fence did not accept a core write",
			);
		}
	}
	if (existing) {
		const exactReplay =
			existing.sessionId === input.sessionId &&
			existing.workItemId === workItemId &&
			stableAttributionJson(existing.metadata) ===
				stableAttributionJson(metadata);
		if (exactReplay) return existing;
		if (input.sharedTargetOk && existing.sessionId === input.sessionId) {
			return existing;
		}
		throw new ExternalAgentIdentityError(
			"immutable_session_conflict",
			"Attribution key is already bound to a different session, work item, or metadata record",
		);
	}
	return diagnoseMutableSession(db, input);
}
