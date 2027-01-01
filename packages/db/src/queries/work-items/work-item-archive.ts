import { and, eq, sql } from "drizzle-orm";
import { jsonParameter } from "../../core-store/pg-sql";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import type { OsWorkspaceViewer } from "../os-workspaces/workspaces";
import type { WorkActor } from "./factory-state";
import { workSearchWorkspaceVisibility } from "./work-item-search";

export async function setCompletedWorkArchive(
	db: DbQueryClient,
	input: {
		orgId: string;
		actor: WorkActor;
		viewer: OsWorkspaceViewer;
		excludeProjectId?: string;
		archived: boolean;
		items: readonly {
			id: string;
			version: number;
			archivedAt: string | null;
		}[];
	},
) {
	const { orgId, actor, viewer, excludeProjectId, archived, items } = input;
	const at = new Date().toISOString();
	const where = and(
		eq(workItems.orgId, orgId),
		eq(workItems.disposition, "completed"),
		archived
			? sql`${workItems.archivedAt} IS NULL`
			: sql`${workItems.archivedAt} IS NOT NULL`,
		workSearchWorkspaceVisibility(db, orgId, viewer),
		excludeProjectId
			? sql`${workItems.projectId} IS DISTINCT FROM ${excludeProjectId}`
			: undefined,
	);
	// Lock the entire reviewed set before changing any row. One stale or
	// inaccessible task cancels the batch, including its history writes.
	const changed = await db.all<{ work_item_id: string }>(sql`
		WITH reviewed AS (
			SELECT * FROM jsonb_to_recordset(${jsonParameter(
				items.map((item) => ({
					id: item.id,
					version: item.version,
					archived_at: item.archivedAt,
					event_id: crypto.randomUUID(),
				})),
			)}) AS r(id text, version bigint, archived_at text, event_id text)
		), eligible AS MATERIALIZED (
			SELECT ${workItems.id} AS id, reviewed.event_id
			FROM ${workItems} JOIN reviewed ON
				${workItems.id} = reviewed.id
				AND ${workItems.version} = reviewed.version
				AND ${workItems.archivedAt} IS NOT DISTINCT FROM reviewed.archived_at
			WHERE ${where}
			ORDER BY ${workItems.id}
			FOR UPDATE OF ${workItems}
		), changed AS (
			UPDATE ${workItems}
			SET archived_at = ${archived ? at : null}
			FROM eligible
			WHERE ${workItems.id} = eligible.id
				AND (SELECT count(*) FROM eligible) = ${items.length}
			RETURNING ${workItems.id}, ${workItems.version}, ${workItems.projectId},
				${workItems.objectiveId}, eligible.event_id
		)
		INSERT INTO ${workEvents} (
			id, org_id, work_item_id, project_id, objective_id, event_type,
			actor_type, actor_id, actor_session_id, payload, occurred_at
		)
		SELECT event_id, ${orgId}, id, project_id, objective_id,
			${archived ? "work.archived" : "work.restored"}, ${actor.type}, ${actor.id},
			${actor.sessionId ?? null}, jsonb_build_object('workItemVersion', version), ${at}
		FROM changed
		RETURNING work_item_id
	`);
	for (const row of changed) noteWorkItemChange(orgId, row.work_item_id);
	return changed.length;
}
