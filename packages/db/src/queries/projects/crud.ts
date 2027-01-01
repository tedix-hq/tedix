import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	asc,
	eq,
	exists,
	inArray,
	isNull,
	type SQL,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { projects, workItems } from "../../schema-pg/tables/work";
import type { DbQueryClient } from "../../query-client";
import {
	type NewProject,
	type Project,
	type ProjectStatus,
} from "../../schema/projects";
import { buildProjectMetadataUpdate } from "./metadata";
import { ProjectPurposeError, validateProjectPurposeChange } from "./purpose";
import { pgTextArray } from "../../core-store/pg-sql";

export interface CreateProjectParams {
	id: string;
	orgId: string;
	key: string;
	name: string;
	description?: string;
	status?: ProjectStatus;
	leadTediId?: string | null;
	ownerUserId?: string | null;
	objectiveId?: string | null;
	targetDate?: string | null;
	metadata?: Record<string, JsonValue>;
	createdAt: string;
}

export interface ListProjectsOptions {
	orgId: string;
	excludeProjectId?: string;
	leadTediId?: string;
	status?: ProjectStatus;
	search?: string;
	ids?: string[];
	limit?: number;
	offset?: number;
}

export interface UpdateProjectParams {
	name?: string;
	description?: string | null;
	status?: ProjectStatus;
	leadTediId?: string | null;
	ownerUserId?: string | null;
	objectiveId?: string | null;
	targetDate?: string | null;
	metadata?: Record<string, JsonValue>;
	workTriage?: JsonValue;
	updatedAt: string;
}

export async function createProject(
	db: DbQueryClient,
	params: CreateProjectParams,
): Promise<Project> {
	const values: NewProject = {
		id: params.id,
		orgId: params.orgId,
		key: params.key,
		name: params.name,
		description: params.description ?? null,
		status: params.status ?? "active",
		leadTediId: params.leadTediId ?? null,
		ownerUserId: params.ownerUserId ?? null,
		objectiveId: params.objectiveId ?? null,
		targetDate: params.targetDate ?? null,
		metadata: params.metadata ?? {},
		createdAt: params.createdAt,
	};
	const rows = await db.insert(projects).values(values).returning();
	return rows[0]!;
}

/** Provision the organization's Inbox and resolve its ID in the same batch. */
export function buildInboxProjectStatements(
	db: DbQueryClient,
	orgId: string,
	createdAt: string,
) {
	const key = "INBOX";
	const insert = db
		.insert(projects)
		.values({ id: crypto.randomUUID(), orgId, key, name: "Inbox", createdAt })
		.onConflictDoNothing({ target: [projects.orgId, projects.key] });
	const selectId = db
		.select({ id: projects.id })
		.from(projects)
		.where(and(eq(projects.orgId, orgId), eq(projects.key, key)));
	return { insert, projectId: sql<string>`(${selectId})` };
}

export async function getProjectById(
	db: DbQueryClient,
	id: string,
): Promise<Project | undefined> {
	const rows = await db.select().from(projects).where(eq(projects.id, id));
	return rows[0];
}

export async function getProjectByKey(
	db: DbQueryClient,
	orgId: string,
	key: string,
): Promise<Project | undefined> {
	const rows = await db
		.select()
		.from(projects)
		.where(and(eq(projects.orgId, orgId), eq(projects.key, key)));
	return rows[0];
}

export async function listProjects(
	db: DbQueryClient,
	options: ListProjectsOptions,
): Promise<{ data: Project[]; total: number }> {
	const { limit = 50, offset = 0 } = options;
	const conditions = [eq(projects.orgId, options.orgId)];
	if (options.excludeProjectId)
		conditions.push(ne(projects.id, options.excludeProjectId));
	if (options.leadTediId)
		conditions.push(eq(projects.leadTediId, options.leadTediId));
	if (options.status) conditions.push(eq(projects.status, options.status));
	if (options.ids) {
		// bound-params: the contract allows at most 100 ids.
		conditions.push(inArray(projects.id, options.ids));
	}
	const search = options.search?.trim();
	if (search) {
		const needle = sql`lower(${search}::text)`;
		conditions.push(
			or(
				...[
					projects.name,
					projects.key,
					projects.status,
					projects.ownerUserId,
					projects.leadTediId,
				].map((column) => sql`strpos(lower(${column}), ${needle}) > 0`),
			)!,
		);
	}
	const whereClause = and(...conditions);
	const data = await db
		.select()
		.from(projects)
		.where(whereClause)
		.orderBy(asc(projects.key))
		.limit(limit)
		.offset(offset);
	const total = await db.$count(projects, whereClause);
	return { data, total };
}

export async function updateProject(
	db: DbQueryClient,
	{ orgId, id }: Pick<Project, "orgId" | "id">,
	params: UpdateProjectParams,
): Promise<Project | undefined> {
	const existing = await getProjectByIdForOrganization(db, orgId, id);
	if (!existing) return undefined;
	const firstObjective = await validateProjectPurposeChange(
		db,
		existing,
		params.objectiveId,
	);
	const set: Record<string, unknown> = { updatedAt: params.updatedAt };
	if (params.name !== undefined) set.name = params.name;
	if (params.description !== undefined) set.description = params.description;
	if (params.status !== undefined) set.status = params.status;
	if (params.status === "archived") {
		set.archivedFromStatus = sql`case when ${projects.status} <> 'archived' then ${projects.status} else ${projects.archivedFromStatus} end`;
		set.archivedAt = sql`coalesce(${projects.archivedAt}, ${params.updatedAt})`;
	}
	if (params.leadTediId !== undefined) set.leadTediId = params.leadTediId;
	if (params.ownerUserId !== undefined) set.ownerUserId = params.ownerUserId;
	if (params.objectiveId !== undefined) set.objectiveId = params.objectiveId;
	if (params.targetDate !== undefined) set.targetDate = params.targetDate;
	const metadata = buildProjectMetadataUpdate(params);
	if (metadata !== undefined) set.metadata = metadata;

	const updateRow = db
		.update(projects)
		.set(set)
		.where(
			and(
				eq(projects.orgId, orgId),
				eq(projects.id, id),
				existing.updatedAt === null
					? isNull(projects.updatedAt)
					: eq(projects.updatedAt, existing.updatedAt),
			),
		)
		.returning();
	let rows: Project[];
	if (firstObjective) {
		// Unclassified Work inherits the objective; bounded exceptions keep their class.
		[rows] = await db.batch([
			updateRow,
			db
				.update(workItems)
				.set({ objectiveId: params.objectiveId, workClass: "objective" })
				.where(
					and(
						eq(workItems.orgId, orgId),
						eq(workItems.projectId, id),
						isNull(workItems.objectiveId),
						or(
							isNull(workItems.workClass),
							eq(workItems.workClass, "objective"),
						),
						exists(
							db
								.select({ id: projects.id })
								.from(projects)
								.where(
									and(
										eq(projects.orgId, orgId),
										eq(projects.id, id),
										eq(projects.objectiveId, params.objectiveId as string),
									),
								),
						),
					),
				),
		]);
	} else {
		rows = await updateRow;
	}
	if (!rows[0]) {
		throw new ProjectPurposeError(
			"PROJECT_CONTEXT_CONFLICT: project changed concurrently; reload and retry",
		);
	}
	return rows[0];
}

/**
 * Soft-archive: status=archived + archivedAt stamped (audit-preserving). Work
 * Items keep their `projectId`; the rollup and project list can still surface
 * archived history. Returns the archived row, or undefined if it was missing.
 */
export async function archiveProject(
	db: DbQueryClient,
	{ orgId, id }: Pick<Project, "orgId" | "id">,
	archivedAt: string,
	condition?: SQL,
): Promise<Project | undefined> {
	const rows = await db
		.update(projects)
		.set({
			status: "archived",
			archivedAt,
			updatedAt: archivedAt,
			archivedFromStatus: sql`case when ${projects.status} <> 'archived' then ${projects.status} else ${projects.archivedFromStatus} end`,
		})
		.where(and(eq(projects.orgId, orgId), eq(projects.id, id), condition))
		.returning();
	return rows[0];
}

export async function restoreProject(
	db: DbQueryClient,
	params: { orgId: string; id: string; updatedAt: string },
): Promise<Project | undefined> {
	const [row] = await db
		.update(projects)
		.set({
			status: sql`${projects.archivedFromStatus}`,
			archivedAt: null,
			archivedFromStatus: null,
			updatedAt: params.updatedAt,
		})
		.where(
			and(
				eq(projects.orgId, params.orgId),
				eq(projects.id, params.id),
				sql`${projects.archivedFromStatus} is not null`,
				sql`(${projects.status} = 'archived' or ${projects.archivedAt} is not null)`,
			),
		)
		.returning();
	return row;
}

export async function getProjectByIdForOrganization(
	db: DbQueryClient,
	orgId: string,
	id: string,
): Promise<Project | undefined> {
	return (
		await db
			.select()
			.from(projects)
			.where(and(eq(projects.id, id), eq(projects.orgId, orgId)))
			.limit(1)
	)[0];
}

/** Names of the given projects in one organization, keyed by project id. */
export async function listProjectNamesByIds(
	db: DbQueryClient,
	params: { orgId: string; projectIds: readonly string[] },
): Promise<Map<string, string>> {
	const names = new Map<string, string>();
	const ids = [...new Set(params.projectIds)];
	if (!ids.length) return names;
	const rows = await db
		.select({ id: projects.id, name: projects.name })
		.from(projects)
		.where(
			and(
				eq(projects.orgId, params.orgId),
				sql`${projects.id} = ANY(${pgTextArray(ids)}::text[])`,
			),
		);
	for (const row of rows) names.set(row.id, row.name);
	return names;
}

/** The organization's active projects by key, for choosing where work goes. */
export async function listActiveProjectsForOrganization(
	db: DbQueryClient,
	orgId: string,
): Promise<Project[]> {
	return db
		.select()
		.from(projects)
		.where(and(eq(projects.orgId, orgId), eq(projects.status, "active")))
		.orderBy(asc(projects.key))
		.limit(500);
}

/**
 * The project a request already points at, or null when it names none. Tried
 * in order: the one active project serving the request's objective, the one
 * active project the named tedi leads, the requester's own default project,
 * then the organization's only active project. Two candidates for a step is
 * no answer; with none left the work waits in triage for a person to pick.
 */
export async function findRequestContextProjectId(
	db: DbQueryClient,
	params: {
		orgId: string;
		objectiveId?: string | null;
		leadTediId?: string | null;
		defaultProjectId?: string | null;
	},
): Promise<string | null> {
	const only = async (
		condition?: ReturnType<typeof eq>,
	): Promise<string | null> => {
		const rows = await db
			.select({ id: projects.id })
			.from(projects)
			.where(
				and(
					eq(projects.orgId, params.orgId),
					eq(projects.status, "active"),
					condition,
				),
			)
			.limit(2);
		return rows.length === 1 ? rows[0]!.id : null;
	};
	return (
		(params.objectiveId
			? await only(eq(projects.objectiveId, params.objectiveId))
			: null) ??
		(params.leadTediId
			? await only(eq(projects.leadTediId, params.leadTediId))
			: null) ??
		(params.defaultProjectId
			? await only(eq(projects.id, params.defaultProjectId))
			: null) ??
		(await only())
	);
}
