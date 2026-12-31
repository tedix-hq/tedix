import type { HandoverItem } from "@tedix/api-contract/schemas/member-removal";
import { and, asc, desc, eq, isNotNull, ne, sql } from "drizzle-orm";
import {
	containsWords,
	jsonParameter,
	pgTextArray,
} from "../core-store/pg-sql";
import { announceCommittedSupervisorChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import {
	memberRemovalRecords,
	organizationMembers,
	organizations,
} from "../schema-pg/tables/access";
import { tedis } from "../schema-pg/tables/tedis";
import type { MemberRole, MemberStatus } from "../schema/organization-members";
import { buildMemberDepartureEffects } from "./member-departure";
import { announceOsWorkspaceChange } from "./os-workspace-events";

type RemovalScope = {
	organizationId: string;
	memberId: string;
	userIds: string[];
};

function ownershipInventory(
	{ organizationId, userIds }: RemovalScope,
	forHandoff = false,
) {
	const person = pgTextArray(userIds);
	const lock = forHandoff ? sql`FOR UPDATE` : sql``;
	return sql`
		owned_tasks AS (
			SELECT id, title FROM work_items
			WHERE org_id = ${organizationId} AND disposition IN ('proposed', 'accepted')
				AND (
					(accountable_owner_type = 'user' AND accountable_owner_id = ANY(${person}::text[]))
					OR (executor_type = 'human' AND executor_id <> 'human' AND executor_id = ANY(${person}::text[]))
				)
			${lock}
		),
		owned_repeating_work AS (
			SELECT id, title, executor_type = 'tedi' AND metadata->>'repeatsSetBy' = ANY(${person}::text[]) AS needs_authorization
			FROM work_items
			WHERE org_id = ${organizationId} AND disposition IN ('proposed', 'accepted')
				AND jsonb_typeof(metadata->'repeats') = 'object'
				AND (id IN (SELECT id FROM owned_tasks) OR metadata->>'repeatsSetBy' = ANY(${person}::text[]))
			${lock}
		),
		owned_workspaces AS (
			SELECT id, name AS title FROM os_workspaces
			WHERE organization_id = ${organizationId}
				AND visibility = 'private' AND owner_user_id = ANY(${person}::text[])
			${lock}
		),
		owned_files AS (
			SELECT DISTINCT ON (id) id, title FROM (
				SELECT output_id AS id, title, 0 AS priority FROM workspace_output_index
				WHERE organization_id = ${organizationId} AND is_current = 1
					AND workspace_id IN (SELECT id FROM owned_workspaces)
				UNION ALL
				SELECT id, name AS title, 1 AS priority FROM os_workspace_resources
				WHERE organization_id = ${organizationId} AND status = 'active'
					AND provider_id = 'tedix' AND resource_type = 'file'
					AND workspace_id IN (SELECT id FROM owned_workspaces)
			) files ORDER BY id, priority, title
		),
		owned_tedis AS (
			SELECT id, name AS title FROM tedis
			WHERE organization_id = ${organizationId} AND owner_user_id = ANY(${person}::text[])
			${lock}
		),
		owned_connections AS (
			SELECT id, label AS title FROM connection_instances
			WHERE organization_id = ${organizationId} AND owner_user_id = ANY(${person}::text[])
			${lock}
		),
		owned_links AS (
			SELECT id, coalesce(nullif(note, ''), concat(resource_type, ' ', resource_id)) AS title FROM os_share_links
			WHERE organization_id = ${organizationId} AND created_by_kind = 'user'
				AND created_by_id = ANY(${person}::text[]) AND revoked_at IS NULL
				AND (expires_at IS NULL OR expires_at > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
			${lock}
		),
		owned_workspace_links AS (
			SELECT id, coalesce(nullif(label, ''), concat('Workspace ', workspace_id)) AS title FROM os_workspace_share_links
			WHERE organization_id = ${organizationId} AND creator_user_id = ANY(${person}::text[])
				AND revoked_at IS NULL
			${lock}
		),
		owned_schedule_rows AS (
			SELECT id, concat('Schedule for skill ', skill_id) AS title,
				report_delivery->>'authorizedBy' = ANY(${person}::text[]) AS needs_authorization
			FROM skill_schedules
			WHERE organization_id = ${organizationId}
				AND (tedi_id IN (SELECT id FROM owned_tedis) OR report_delivery->>'authorizedBy' = ANY(${person}::text[]))
			${lock}
		),
		inventory AS (
			SELECT
				(SELECT count(*)::int FROM owned_tasks) AS "openTasks",
				(SELECT count(*)::int FROM owned_workspaces) AS "privateWorkspaces",
				(SELECT count(*)::int FROM owned_files) AS "privateFiles",
				(SELECT count(*)::int FROM owned_tedis) AS "tedis",
				(SELECT count(*)::int FROM owned_connections) AS "connections",
				(SELECT (count(*) + (SELECT count(*) FROM owned_workspace_links))::int FROM owned_links) AS "shareLinks",
				(SELECT (count(*) + (SELECT count(*) FROM owned_repeating_work))::int FROM owned_schedule_rows) AS "repeatingTasks",
				(EXISTS (SELECT 1 FROM owned_schedule_rows WHERE needs_authorization)
					OR EXISTS (SELECT 1 FROM owned_repeating_work WHERE needs_authorization)) AS "needsScheduleAuthorization",
				md5(jsonb_build_array(
					ARRAY(SELECT id FROM owned_tasks ORDER BY id),
					ARRAY(SELECT id FROM owned_repeating_work ORDER BY id),
					ARRAY(SELECT id FROM owned_workspaces ORDER BY id),
					ARRAY(SELECT id FROM owned_files ORDER BY id),
					ARRAY(SELECT id FROM owned_tedis ORDER BY id),
					ARRAY(SELECT id FROM owned_connections ORDER BY id),
					ARRAY(SELECT id FROM owned_links ORDER BY id),
					ARRAY(SELECT id FROM owned_workspace_links ORDER BY id),
					ARRAY(SELECT id FROM owned_schedule_rows ORDER BY id)
				)::text) AS "reviewedInventory"
		)`;
}

export async function readMemberRemovalInventory(
	db: DbQueryClient,
	scope: RemovalScope,
) {
	const [result] = await db.all<{
		openTasks: number;
		privateWorkspaces: number;
		privateFiles: number;
		tedis: number;
		connections: number;
		shareLinks: number;
		repeatingTasks: number;
		needsScheduleAuthorization: boolean;
		reviewedInventory: string;
	}>(sql`WITH ${ownershipInventory(scope)} SELECT * FROM inventory`);
	if (!result) throw new Error("Member removal inventory is unavailable");
	return result;
}

export function listMemberRemovalRecipients(
	db: DbQueryClient,
	scope: RemovalScope,
) {
	return db
		.select({
			memberId: organizationMembers.id,
			name: sql<string>`coalesce(${organizationMembers.name}, ${organizationMembers.email})`,
			email: organizationMembers.email,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, scope.organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
				ne(organizationMembers.id, scope.memberId),
			),
		)
		.orderBy(asc(organizationMembers.name), asc(organizationMembers.id));
}

export function listMemberRemovalScheduleHosts(
	db: DbQueryClient,
	organizationId: string,
) {
	return db
		.select({ slug: tedis.slug, ownerUserId: tedis.ownerUserId })
		.from(tedis)
		.where(eq(tedis.organizationId, organizationId));
}

export async function listMemberRemovalRecords(
	db: DbQueryClient,
	input: {
		organizationId: string;
		limit: number;
		offset: number;
		role?: MemberRole;
		search?: string;
	},
) {
	const { organizationId, limit, offset, role, search } = input;
	const records = memberRemovalRecords;
	const filter = and(
		eq(records.organizationId, organizationId),
		role ? eq(records.role, role) : undefined,
		...(search
			? containsWords(
					sql`lower(coalesce(${records.name}, '') || ' ' || ${records.email})`,
					search,
				)
			: []),
	);
	const [data, total] = await Promise.all([
		db
			.select({
				id: records.id,
				memberId: records.memberId,
				name: records.name,
				email: records.email,
				role: records.role,
				removedAt: records.removedAt,
				removedBy: records.removedBy,
			})
			.from(records)
			.where(filter)
			.orderBy(desc(records.removedAt), desc(records.id))
			.limit(limit)
			.offset(offset),
		db.$count(records, filter),
	]);
	return {
		data,
		pagination: { limit, offset, total, hasMore: offset + limit < total },
	};
}

export async function getMemberRemovalRecord(
	db: DbQueryClient,
	{ organizationId, removalId }: { organizationId: string; removalId: string },
) {
	const records = memberRemovalRecords;
	const [record] = await db
		.select()
		.from(records)
		.where(
			and(
				eq(records.organizationId, organizationId),
				eq(records.id, removalId),
			),
		);
	return record;
}

export async function commitMemberRemoval(
	db: DbQueryClient,
	scope: RemovalScope & {
		role: MemberRole;
		status: MemberStatus | null;
		userId: string | null;
		removedById: string;
		removedBy: string;
		inheritedSchedules: Omit<HandoverItem, "newOwner">[];
		newOwnerMemberId?: string;
		reviewedInventory?: string;
	},
) {
	const {
		organizationId,
		memberId,
		role,
		status,
		userId,
		newOwnerMemberId,
		reviewedInventory,
	} = scope;
	const now = new Date().toISOString();
	const person = pgTextArray(scope.userIds);
	const [, [result], notices] = await db.batch([
		// Use the same organization lock as self-departure and owner demotion.
		db.run(
			sql`SELECT id FROM ${organizations} WHERE id = ${organizationId} FOR NO KEY UPDATE`,
		),
		db.all<{
			removed: boolean;
			workspace_ids: string[];
			moved_tasks: boolean;
		}>(sql`
			WITH ${ownershipInventory(scope, true)},
			recipient AS (
				SELECT user_id, coalesce(nullif(trim(name), ''), email) AS display_name FROM ${organizationMembers}
				WHERE organization_id = ${organizationId} AND id = ${newOwnerMemberId ?? null}
					AND id <> ${memberId} AND user_id IS NOT NULL AND user_id IS DISTINCT FROM ${userId}
					AND kind = 'human' AND status = 'active'
				FOR NO KEY UPDATE
			),
			departure AS (
				UPDATE ${organizationMembers}
				SET status = 'left', custom_permissions = NULL, updated_at = ${now}
				FROM inventory
				WHERE organization_id = ${organizationId} AND id = ${memberId}
					AND user_id IS NOT DISTINCT FROM ${userId} AND role = ${role} AND role <> 'owner'
					AND status IS NOT DISTINCT FROM ${status} AND status IS DISTINCT FROM 'left'
					AND NOT inventory."needsScheduleAuthorization"
					AND (
						(${newOwnerMemberId ?? null}::text IS NOT NULL AND EXISTS (SELECT 1 FROM recipient)
							AND inventory."reviewedInventory" = ${reviewedInventory ?? null})
						OR (${newOwnerMemberId ?? null}::text IS NULL AND inventory."openTasks" = 0
							AND inventory."privateWorkspaces" = 0 AND inventory."tedis" = 0
							AND inventory."connections" = 0 AND inventory."shareLinks" = 0
							AND inventory."repeatingTasks" = 0)
					)
				RETURNING id, kind, name, email, role
			),
			handoff AS (
				SELECT user_id, display_name FROM recipient CROSS JOIN departure
			),
			moved_tasks AS (
				UPDATE work_items
				SET accountable_owner_id = CASE
						WHEN accountable_owner_type = 'user' AND accountable_owner_id = ANY(${person}::text[])
						THEN handoff.user_id ELSE accountable_owner_id END,
					executor_id = CASE
						WHEN executor_type = 'human' AND executor_id <> 'human' AND executor_id = ANY(${person}::text[])
						THEN handoff.user_id ELSE executor_id END,
					metadata = CASE
						WHEN executor_type = 'human' AND jsonb_typeof(metadata->'repeats') = 'object'
							AND metadata->>'repeatsSetBy' = ANY(${person}::text[])
						THEN jsonb_set(metadata, '{repeatsSetBy}', to_jsonb(handoff.user_id))
						ELSE metadata END,
					updated_at = ${now}, version = version + 1
				FROM handoff
				WHERE id IN (SELECT id FROM owned_tasks)
					OR id IN (SELECT id FROM owned_repeating_work)
				RETURNING id
			),
			moved_workspaces AS (
				UPDATE os_workspaces SET owner_user_id = handoff.user_id, updated_at = ${now}
				FROM handoff WHERE id IN (SELECT id FROM owned_workspaces) RETURNING id
			),
			moved_tedis AS (
				UPDATE tedis SET owner_user_id = handoff.user_id, updated_at = ${now}
				FROM handoff WHERE id IN (SELECT id FROM owned_tedis) RETURNING id
			),
			moved_connections AS (
				UPDATE connection_instances SET owner_user_id = handoff.user_id
				FROM handoff WHERE id IN (SELECT id FROM owned_connections) RETURNING id
			),
			moved_links AS (
				UPDATE os_share_links SET created_by_id = handoff.user_id
				FROM handoff WHERE id IN (SELECT id FROM owned_links) RETURNING id
			),
			moved_workspace_links AS (
				UPDATE os_workspace_share_links SET creator_user_id = handoff.user_id
				FROM handoff WHERE id IN (SELECT id FROM owned_workspace_links) RETURNING id
			),
			handed_over AS (
				SELECT 'task' AS kind, id, title FROM owned_tasks WHERE id IN (SELECT id FROM moved_tasks)
				UNION ALL SELECT 'workspace', id, title FROM owned_workspaces WHERE id IN (SELECT id FROM moved_workspaces)
				UNION ALL SELECT 'file', id, title FROM owned_files WHERE EXISTS (SELECT 1 FROM moved_workspaces)
				UNION ALL SELECT 'tedi', id, title FROM owned_tedis WHERE id IN (SELECT id FROM moved_tedis)
				UNION ALL SELECT 'connection', id, title FROM owned_connections WHERE id IN (SELECT id FROM moved_connections)
				UNION ALL SELECT 'shareLink', id, title FROM owned_links WHERE id IN (SELECT id FROM moved_links)
				UNION ALL SELECT 'workspaceLink', id, title FROM owned_workspace_links WHERE id IN (SELECT id FROM moved_workspace_links)
				UNION ALL SELECT 'repeatingTask', id, title FROM owned_schedule_rows WHERE EXISTS (SELECT 1 FROM moved_tedis)
				UNION ALL SELECT 'repeatingTask', id, title FROM owned_repeating_work WHERE id IN (SELECT id FROM moved_tasks)
				UNION ALL SELECT kind, id, title FROM jsonb_to_recordset(${jsonParameter(scope.inheritedSchedules)})
					AS schedule(kind text, id text, title text) WHERE EXISTS (SELECT 1 FROM moved_tedis)
			),
			record_items AS (
				SELECT kind, id, title, (SELECT display_name FROM handoff) AS new_owner FROM handed_over
				UNION ALL
				SELECT 'taskStewardship', id, title, NULL FROM work_items
				WHERE org_id = ${organizationId} AND disposition IN ('proposed', 'accepted')
					AND steward_type = 'user' AND steward_id = ANY(${person}::text[])
			),
			removal_record AS (
				INSERT INTO ${memberRemovalRecords}
					(id, organization_id, member_id, name, email, role, removed_at, removed_by, removed_by_id, items)
				SELECT ${crypto.randomUUID()}, ${organizationId}, id, name, email, role, ${now},
					${scope.removedBy}, ${scope.removedById},
					coalesce((SELECT jsonb_agg(jsonb_build_object(
						'kind', kind, 'id', id, 'title', title, 'newOwner', new_owner
					) ORDER BY kind, title, id) FROM record_items), '[]'::jsonb)
				FROM departure WHERE kind = 'human' AND ${status ?? null}::text IS DISTINCT FROM 'invited'
				RETURNING id
			)
			SELECT EXISTS (SELECT 1 FROM departure) AS removed,
				ARRAY(SELECT id FROM moved_workspaces) AS workspace_ids,
				EXISTS (SELECT 1 FROM moved_tasks) AS moved_tasks
		`),
		// Apply departure safeguards only to records still tied to this person.
		...(userId && status !== "invited"
			? buildMemberDepartureEffects(db, {
					organizationId,
					memberId,
					userId,
					now,
				})
			: ([] as const)),
	]);
	if (!result?.removed) return false;
	for (const workspaceId of result.workspace_ids)
		await announceOsWorkspaceChange(db, workspaceId, "access");
	if (result.moved_tasks || notices?.length)
		announceCommittedSupervisorChange(organizationId);
	return true;
}
