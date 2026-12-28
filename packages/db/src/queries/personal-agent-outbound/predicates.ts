import { and, eq, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { jsonRead as coreJsonRead } from "../../core-store/pg-sql";
import { userConfigs } from "../../schema-pg/tables/organizations";
import { workInteractionResponses } from "../../schema-pg/tables/work-interactions";

export const ENROLLMENT_NAMESPACE = "personal-agent-inbound.v1";

// JSON operators must bind before concatenation and casts in ledger keys.
export function jsonRead(...args: Parameters<typeof coreJsonRead>) {
	return sql`(${coreJsonRead(...args)})`;
}
export function jsonText(column: SQLWrapper): SQL<string> {
	return sql`(${column})::text`;
}
export function enrollmentActive(value: SQLWrapper) {
	return sql`${jsonRead(value, ["active"], "json")} IN ('true'::jsonb, '1'::jsonb)`;
}

/** A user's direct, final answer: no agent session, actor, triage or auto-draft. */
export function directUserAnswer(userId: SQLWrapper | string) {
	const r = alias(workInteractionResponses, "r");
	return and(
		eq(r.responderType, "user"),
		eq(r.responderId, userId),
		eq(r.resolvesRequest, true),
		eq(r.responseKind, "answer"),
		isNull(r.responderSessionId),
		isNull(r.responderExternalSessionKey),
		sql`${jsonRead(r.metadata, ["actor"])} IS NULL`,
		sql`coalesce(${jsonRead(r.metadata, ["source"])},'') NOT IN ('triage-fyi','auto-reply')`,
		sql`coalesce(${jsonRead(r.metadata, ["draftOutcome"])},'')<>'auto'`,
	);
}

/** The active enrollment row for one user and `${orgId}:${agentId}` key. */
export function activeEnrollment(userId: string, key: string) {
	const cfg = alias(userConfigs, "cfg");
	return and(
		eq(cfg.userId, userId),
		eq(cfg.namespace, ENROLLMENT_NAMESPACE),
		eq(cfg.key, key),
		enrollmentActive(cfg.value),
	);
}
