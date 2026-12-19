import {
	and,
	eq,
	isNotNull,
	isNull,
	not,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, likeText } from "../../core-store/dialect";
import { skillRunArtifacts, skillRuns } from "../../schema/cognitive";

/** The legacy REVOKED audit markers: exactly `REVOKED` or a `REVOKED:` prefix. */
function revokedMarker(error: SQLWrapper): SQL {
	return sql`(COALESCE(${error}, '') = 'REVOKED' OR substr(COALESCE(${error}, ''), 1, 8) = 'REVOKED:')`;
}

/** Run row is not tombstoned and carries no legacy REVOKED audit marker. */
export function runEnterable(db: DbClient): SQL {
	const r = coreTable(db, skillRuns);
	return and(isNull(r.workflowRetiredAt), not(revokedMarker(r.error)))!;
}

/** A JSON field of `content_inline`, or NULL when the content is not JSON. */
export function receiptField(
	db: DbClient,
	path: readonly string[],
	kind: "text" | "number" = "text",
): SQL {
	const content = coreTable(db, skillRunArtifacts).contentInline;
	return coreStore(db) === "postgres"
		? sql`CASE WHEN ${content} IS JSON THEN ${jsonRead(db, sql`(${content})::jsonb`, path, kind)} END`
		: sql`CASE WHEN json_valid(${content}) THEN ${jsonRead(db, content, path, kind)} END`;
}

/** An operator-aborted restart receipt permanently retires the instance. */
export function operatorAbortedRestart(db: DbClient, runId: string) {
	const a = coreTable(db, skillRunArtifacts);
	return db
		.select({ id: a.id })
		.from(a)
		.where(
			and(
				eq(a.runId, runId),
				likeText(db, a.path, "controls/restarts/%"),
				sql`${receiptField(db, ["status"])} = 'rejected'`,
				sql`${receiptField(db, ["resolution", "action"])} = 'operator_abort'`,
			),
		);
}

export async function isSkillRunWorkflowRetired(
	db: DbClient,
	runId: string,
): Promise<boolean> {
	const r = coreTable(db, skillRuns);
	const [run] = await db
		.select({ id: r.id })
		.from(r)
		.where(
			and(
				eq(r.id, runId),
				or(isNotNull(r.workflowRetiredAt), revokedMarker(r.error)),
			),
		)
		.limit(1);
	if (run) return true;
	const [aborted] = await operatorAbortedRestart(db, runId).limit(1);
	return aborted != null;
}
