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
import { memberSubject } from "./member-subject";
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
			SELECT id, title, workspace_id, project_id FROM work_items
			WHERE org_id = ${organizationId} AND disposition IN ('proposed', 'accepted')
				AND (
					(accountable_owner_type = 'user' AND accountable_owner_id = ANY(${person}::text[]))
					OR (executor_type = 'human' AND executor_id <> 'human' AND executor_id = ANY(${person}::text[]))
				)
			${lock}
		),
		owned_repeating_work AS (
			SELECT id, title, workspace_id, project_id, start_at AS next_run_at,
				executor_type = 'tedi' AND metadata->>'repeatsSetBy' = ANY(${person}::text[]) AS person_authorized,
				(metadata->'repeatsPaused') IS NOT DISTINCT FROM 'true'::jsonb AS paused,
				id IN (SELECT id FROM owned_tasks) AS owned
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
			SELECT DISTINCT ON (id) id, title, workspace_id, access_envelope, named_upload FROM (
				SELECT output_id AS id, title, workspace_id, access_envelope,
					NULL::boolean AS named_upload, 0 AS priority FROM workspace_output_index
				WHERE organization_id = ${organizationId} AND is_current = 1
					AND workspace_id IN (SELECT id FROM owned_workspaces)
				UNION ALL
				SELECT id, name AS title, workspace_id, NULL,
					connection_scope = 'tenant' AS named_upload, 1 AS priority FROM os_workspace_resources
				WHERE organization_id = ${organizationId} AND status = 'active'
					AND provider_id = 'tedix' AND resource_type = 'file'
					AND workspace_id IN (SELECT id FROM owned_workspaces)
			) files ORDER BY id, priority, title
		),
		owned_tedis AS (
			SELECT id, name AS title, scope FROM tedis
			WHERE organization_id = ${organizationId} AND owner_user_id = ANY(${person}::text[])
			${lock}
		),
		owned_connections AS (
			SELECT id, label AS title,
				(problem IS NOT NULL OR jsonb_array_length(token_ids) = 0) AS needs_account
			FROM connection_instances
			WHERE organization_id = ${organizationId} AND owner_user_id = ANY(${person}::text[])
			${lock}
		),
		owned_links AS (
			SELECT id, coalesce(nullif(note, ''), concat(resource_type, ' ', resource_id)) AS title,
				note, resource_type, resource_id, pinned_revision_id, folder_path
			FROM os_share_links
			WHERE organization_id = ${organizationId} AND created_by_kind = 'user'
				AND created_by_id = ANY(${person}::text[]) AND revoked_at IS NULL
				AND (expires_at IS NULL OR expires_at > to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
			${lock}
		),
		owned_workspace_links AS (
			SELECT id, coalesce(nullif(label, ''), concat('Workspace ', workspace_id)) AS title,
				label, workspace_id
			FROM os_workspace_share_links
			WHERE organization_id = ${organizationId} AND creator_user_id = ANY(${person}::text[])
				AND revoked_at IS NULL
			${lock}
		),
		owned_schedule_rows AS (
			SELECT id, skill_id, next_fire_at, NOT enabled AS paused,
				(SELECT title FROM skill_entries WHERE skill_entries.id = skill_schedules.skill_id
					AND skill_entries.organization_id = ${organizationId}
					AND EXISTS (SELECT 1 FROM tedis WHERE tedis.id = skill_schedules.tedi_id
						AND tedis.organization_id = ${organizationId} AND tedis.scope = 'organization')) AS title,
				report_delivery->>'authorizedBy' = ANY(${person}::text[]) AS person_authorized,
				tedi_id IN (SELECT id FROM owned_tedis) AS owned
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
				((SELECT count(*) FROM owned_schedule_rows WHERE owned OR (person_authorized AND NOT paused))
					+ (SELECT count(*) FROM owned_repeating_work WHERE owned OR NOT paused))::int AS "repeatingTasks",
				(EXISTS (SELECT 1 FROM owned_schedule_rows WHERE person_authorized AND NOT paused)
					OR EXISTS (SELECT 1 FROM owned_repeating_work WHERE person_authorized AND NOT paused)) AS "needsScheduleAuthorization",
				(SELECT coalesce(jsonb_agg(detail ORDER BY detail->>'title', detail->>'id'), '[]'::jsonb) FROM (
					SELECT jsonb_build_object('kind', 'skill', 'id', skill_id, 'title', coalesce(title, 'Skill schedule'),
						'paused', paused, 'nextRunAt', next_fire_at) AS detail
					FROM owned_schedule_rows WHERE person_authorized
					UNION ALL
					SELECT jsonb_build_object('kind', 'work', 'id', id, 'title', title,
						'paused', paused, 'nextRunAt', next_run_at, 'workspaceId', workspace_id, 'projectId', project_id) AS detail
					FROM owned_repeating_work WHERE person_authorized
				) schedule_details) AS "personSchedules",
				md5(jsonb_build_array(
					ARRAY(SELECT id FROM owned_tasks ORDER BY id),
					ARRAY(SELECT id FROM owned_repeating_work ORDER BY id),
					ARRAY(SELECT id FROM owned_workspaces ORDER BY id),
					ARRAY(SELECT id FROM owned_files ORDER BY id),
					ARRAY(SELECT id FROM owned_tedis ORDER BY id),
					ARRAY(SELECT jsonb_build_array(id, needs_account) FROM owned_connections ORDER BY id),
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
	const { organizationId } = scope;
	const [result] = await db.all<{
		openTasks: number;
		privateWorkspaces: number;
		privateFiles: number;
		tedis: number;
		connections: number;
		shareLinks: number;
		repeatingTasks: number;
		needsScheduleAuthorization: boolean;
		personSchedules: Array<{
			kind: "skill" | "work";
			id: string;
			title: string;
			paused: boolean;
			nextRunAt: string | null;
			workspaceId?: string | null;
			projectId?: string | null;
		}>;
		reviewedInventory: string;
		items: {
			kind: HandoverItem["kind"];
			id: string;
			title: string | null;
			workspace_id: string | null;
			project_id: string | null;
			needs_account: boolean | null;
			check_sources: boolean;
			access_envelope: string | null;
		}[];
	}>(sql`
		WITH ${ownershipInventory(scope)},
		preview_items(kind, id, title, workspace_id, project_id, needs_account, check_sources, access_envelope) AS (
			SELECT 'task'::text, id, title, workspace_id, project_id, false, false, NULL::text FROM owned_tasks
			UNION ALL SELECT 'repeatingTask', id, title, workspace_id, project_id, false, false, NULL FROM owned_repeating_work
				WHERE owned OR NOT coalesce(person_authorized, false)
			UNION ALL SELECT 'workspace', id, title, id, NULL, false, false, NULL FROM owned_workspaces
			UNION ALL SELECT 'file', id, CASE WHEN named_upload IS DISTINCT FROM false THEN title END,
				workspace_id, NULL, false, named_upload IS NULL, access_envelope FROM owned_files
			UNION ALL SELECT 'tedi', id, CASE WHEN scope = 'organization' THEN title END, NULL, NULL, false, false, NULL FROM owned_tedis
			UNION ALL SELECT 'connection', id, title, NULL, NULL, needs_account, false, NULL FROM owned_connections
			UNION ALL SELECT 'repeatingTask', id, NULL, NULL, NULL, false, false, NULL FROM owned_schedule_rows WHERE owned
			UNION ALL
			SELECT 'workspaceLink', links.id,
				CASE WHEN workspace.id IS NOT NULL THEN coalesce(nullif(links.label, ''), workspace.name) END,
				workspace.id, NULL, false, false, NULL
			FROM owned_workspace_links links
			LEFT JOIN os_workspaces workspace ON workspace.id = links.workspace_id
				AND workspace.organization_id = ${organizationId} AND workspace.visibility = 'org'
			UNION ALL
			SELECT 'shareLink', links.id,
				CASE WHEN coalesce(workspace.id, gadget.id, output.output_id) IS NOT NULL
					THEN coalesce(nullif(links.note, ''), nullif(links.folder_path, ''), workspace.name, gadget.name, output.title) END,
				coalesce(workspace.id, gadget.workspace_id, output.workspace_id), NULL, false,
				links.resource_type = 'output', output.access_envelope
			FROM owned_links links
			LEFT JOIN os_workspaces workspace ON workspace.id = links.resource_id
				AND workspace.organization_id = ${organizationId} AND links.resource_type IN ('workspace', 'folder')
			LEFT JOIN os_gadgets gadget ON gadget.id = links.resource_id
				AND gadget.organization_id = ${organizationId} AND links.resource_type = 'gadget'
			LEFT JOIN LATERAL (
				SELECT output_id, title, workspace_id, access_envelope
				FROM workspace_output_index
				WHERE organization_id = ${organizationId} AND links.resource_type = 'output'
					AND output_id = links.resource_id AND status = 'active'
					AND (revision_id = links.pinned_revision_id OR (links.pinned_revision_id IS NULL AND is_current = 1))
				ORDER BY revision DESC LIMIT 1
			) output ON true
		)
		SELECT inventory.*,
			coalesce((SELECT jsonb_agg(to_jsonb(item) ORDER BY kind, title, id) FROM preview_items item), '[]'::jsonb) AS items
		FROM inventory
	`);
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
		.select({
			slug: tedis.slug,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
			status: tedis.status,
			scope: tedis.scope,
			ownerUserId: tedis.ownerUserId,
		})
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
				SELECT user_id, ${memberSubject(organizationMembers.userId)} AS workspace_owner_id,
					coalesce(nullif(trim(name), ''), email) AS display_name FROM ${organizationMembers}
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
				SELECT user_id, workspace_owner_id, display_name FROM recipient CROSS JOIN departure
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
					OR id IN (SELECT id FROM owned_repeating_work WHERE owned OR NOT paused)
				RETURNING id
			),
			moved_workspaces AS (
				UPDATE os_workspaces SET owner_user_id = handoff.workspace_owner_id, updated_at = ${now}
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
				UNION ALL SELECT 'repeatingTask', id, coalesce(title, 'Skill schedule') FROM owned_schedule_rows WHERE owned AND EXISTS (SELECT 1 FROM moved_tedis)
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
