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
import { jsonRead, likeText } from "../../core-store/pg-sql";
import { skillRunArtifacts, skillRuns } from "../../schema-pg/core";

/** The legacy REVOKED audit markers: exactly `REVOKED` or a `REVOKED:` prefix. */
function revokedMarker(error: SQLWrapper): SQL {
	return sql`(COALESCE(${error}, '') = 'REVOKED' OR substr(COALESCE(${error}, ''), 1, 8) = 'REVOKED:')`;
}

/** Run row is not tombstoned and carries no legacy REVOKED audit marker. */
export function runEnterable(): SQL {
	return and(
		isNull(skillRuns.workflowRetiredAt),
		not(revokedMarker(skillRuns.error)),
	)!;
}

/** A JSON field of `content_inline`, or NULL when the content is not JSON. */
export function receiptField(
	path: readonly string[],
	kind: "text" | "number" = "text",
): SQL {
	const content = skillRunArtifacts.contentInline;
	return sql`CASE WHEN ${content} IS JSON THEN ${jsonRead(sql`(${content})::jsonb`, path, kind)} END`;
}

/** An operator-aborted restart receipt permanently retires the instance. */
export function operatorAbortedRestart(db: DbClient, runId: string) {
	return db
		.select({ id: skillRunArtifacts.id })
		.from(skillRunArtifacts)
		.where(
			and(
				eq(skillRunArtifacts.runId, runId),
				likeText(skillRunArtifacts.path, "controls/restarts/%"),
				sql`${receiptField(["status"])} = 'rejected'`,
				sql`${receiptField(["resolution", "action"])} = 'operator_abort'`,
			),
		);
}

export async function isSkillRunWorkflowRetired(
	db: DbClient,
	runId: string,
): Promise<boolean> {
	const [run] = await db
		.select({ id: skillRuns.id })
		.from(skillRuns)
		.where(
			and(
				eq(skillRuns.id, runId),
				or(
					isNotNull(skillRuns.workflowRetiredAt),
					revokedMarker(skillRuns.error),
				),
			),
		)
		.limit(1);
	if (run) return true;
	const [aborted] = await operatorAbortedRestart(db, runId).limit(1);
	return aborted != null;
}
