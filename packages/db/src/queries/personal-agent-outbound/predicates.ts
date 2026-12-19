import { and, eq, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead as coreJsonRead } from "../../core-store/dialect";
import { userConfigs } from "../../schema/user-configs";
import { workInteractionResponses } from "../../schema/work-interactions";

export const ENROLLMENT_NAMESPACE = "personal-agent-inbound.v1";
export function outboundAlias<T extends Parameters<typeof sqliteAlias>[0]>(
	db: object,
	table: T,
	name: string,
): T {
	return (
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(coreTable(db, table), name)
			: sqliteAlias(table, name)
	) as T;
}

// JSON operators must bind before concatenation and casts in ledger keys.
export function jsonRead(...args: Parameters<typeof coreJsonRead>) {
	return sql`(${coreJsonRead(...args)})`;
}
export function jsonText(db: object, column: SQLWrapper): SQL<string> {
	return coreStore(db) === "postgres" ? sql`(${column})::text` : sql`${column}`;
}
export function enrollmentActive(db: object, value: SQLWrapper) {
	return coreStore(db) === "postgres"
		? sql`${jsonRead(db, value, ["active"], "json")} IN ('true'::jsonb, '1'::jsonb)`
		: sql`${jsonRead(db, value, ["active"])} = 1`;
}

/** A user's direct, final answer: no agent session, actor, triage or auto-draft. */
export function directUserAnswer(db: object, userId: SQLWrapper | string) {
	const r = outboundAlias(db, workInteractionResponses, "r");
	return and(
		eq(r.responderType, "user"),
		eq(r.responderId, userId),
		eq(r.resolvesRequest, true),
		eq(r.responseKind, "answer"),
		isNull(r.responderSessionId),
		isNull(r.responderExternalSessionKey),
		sql`${jsonRead(db, r.metadata, ["actor"])} IS NULL`,
		sql`coalesce(${jsonRead(db, r.metadata, ["source"])},'') NOT IN ('triage-fyi','auto-reply')`,
		sql`coalesce(${jsonRead(db, r.metadata, ["draftOutcome"])},'')<>'auto'`,
	);
}

/** The active enrollment row for one user and `${orgId}:${agentId}` key. */
export function activeEnrollment(db: object, userId: string, key: string) {
	const cfg = outboundAlias(db, userConfigs, "cfg");
	return and(
		eq(cfg.userId, userId),
		eq(cfg.namespace, ENROLLMENT_NAMESPACE),
		eq(cfg.key, key),
		enrollmentActive(db, cfg.value),
	);
}
