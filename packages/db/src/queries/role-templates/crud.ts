import { and, asc, count, eq, isNull, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	type NewRoleTemplate,
	type RoleTemplate,
	roleTemplates as schemaRoleTemplates,
} from "../../schema/role-templates";
import type {
	CreateRoleTemplateParams,
	ListRoleTemplatesOptions,
	UpdateRoleTemplateParams,
} from "./types";

export async function createRoleTemplate(
	db: DbClient,
	params: CreateRoleTemplateParams,
): Promise<RoleTemplate> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const values: NewRoleTemplate = {
		id: params.id ?? crypto.randomUUID(),
		orgId: params.orgId ?? null,
		key: params.key,
		name: params.name,
		description: params.description ?? null,
		persona: params.persona,
		standingObjectives: params.standingObjectives ?? [],
		tags: params.tags ?? [],
		capabilityProfile: params.capabilityProfile ?? "standard",
		cronTemplateNames: params.cronTemplateNames ?? [],
		metadata: params.metadata ?? {},
		createdAt: params.createdAt ?? new Date().toISOString(),
	};
	const rows = await db.insert(roleTemplates).values(values).returning();
	return rows[0]!;
}

/** Copy one current platform blueprint into an organization without overwriting
 * an existing (including archived) organization template. The single statement
 * copies the same source revision across all fields, even for large personas. */
export async function copyPlatformRoleTemplate(
	db: DbClient,
	params: { sourceId: string; orgId: string; now?: string },
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const id = crypto.randomUUID();
	const now = params.now ?? new Date().toISOString();
	const rows = await db
		.insert(roleTemplates)
		.select(
			db
				.select({
					id: sql<string>`${id}`.as("id"),
					orgId: sql<string>`${params.orgId}`.as("org_id"),
					key: roleTemplates.key,
					name: roleTemplates.name,
					description: roleTemplates.description,
					persona: roleTemplates.persona,
					standingObjectives: roleTemplates.standingObjectives,
					tags: roleTemplates.tags,
					capabilityProfile: roleTemplates.capabilityProfile,
					cronTemplateNames: roleTemplates.cronTemplateNames,
					metadata: roleTemplates.metadata,
					createdAt: sql<string>`${now}`.as("created_at"),
					updatedAt: sql<string | null>`null`.as("updated_at"),
					archivedAt: sql<string | null>`null`.as("archived_at"),
				})
				.from(roleTemplates)
				.where(
					and(
						eq(roleTemplates.id, params.sourceId),
						isNull(roleTemplates.orgId),
						isNull(roleTemplates.archivedAt),
					),
				),
		)
		.onConflictDoNothing()
		.returning();
	return rows[0];
}

/**
 * Exact-key lookup scoped to one owner. `orgId: null` targets platform-wide
 * templates specifically (NOT "any org"). Archived rows are included so callers
 * can detect a soft-archived key before re-creating it.
 */
export async function getRoleTemplateByKey(
	db: DbClient,
	params: { key: string; orgId: string | null },
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const ownerCondition =
		params.orgId === null
			? isNull(roleTemplates.orgId)
			: eq(roleTemplates.orgId, params.orgId);
	const rows = await db
		.select()
		.from(roleTemplates)
		.where(and(eq(roleTemplates.key, params.key), ownerCondition));
	return rows[0];
}

/**
 * List an org's templates plus platform-wide (orgId null) blueprints. When
 * `orgId` is omitted, only platform templates are returned. Archived templates
 * are excluded unless `includeArchived` is set.
 */
export async function listRoleTemplates(
	db: DbClient,
	options: ListRoleTemplatesOptions = {},
): Promise<{ data: RoleTemplate[]; total: number }> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const { limit = 50, offset = 0, includeArchived = false } = options;
	const scopeCondition =
		options.orgId != null
			? or(eq(roleTemplates.orgId, options.orgId), isNull(roleTemplates.orgId))
			: isNull(roleTemplates.orgId);
	const whereClause = includeArchived
		? scopeCondition
		: and(scopeCondition, isNull(roleTemplates.archivedAt));

	const [data, totals] = await db.batch([
		db
			.select()
			.from(roleTemplates)
			.where(whereClause)
			.orderBy(asc(roleTemplates.key))
			.limit(limit)
			.offset(offset),
		db.select({ total: count() }).from(roleTemplates).where(whereClause),
	]);
	const total = totals[0]?.total ?? 0;
	return { data, total };
}

/**
 * Resolve a template by id only among the templates visible to one org: its
 * own plus platform-wide (orgId null) blueprints, matching `listRoleTemplates`.
 * Another org's row is never loaded, so a foreign id looks absent.
 */
export async function getRoleTemplateByIdForOrganization(
	db: DbClient,
	id: string,
	organizationId: string,
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const rows = await db
		.select()
		.from(roleTemplates)
		.where(
			and(
				eq(roleTemplates.id, id),
				or(
					eq(roleTemplates.orgId, organizationId),
					isNull(roleTemplates.orgId),
				),
			),
		);
	return rows[0];
}

/**
 * Update the editable fields of an ORG-OWNED template. Scoped by `orgId`, so a
 * platform-wide (org null) or another org's row never matches. `key` is
 * immutable. Returns undefined when no such org template exists.
 */
export async function updateRoleTemplate(
	db: DbClient,
	params: { id: string; orgId: string } & UpdateRoleTemplateParams,
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const { id, orgId, updatedAt, ...fields } = params;
	const changes = Object.fromEntries(
		Object.entries(fields).filter(([, value]) => value !== undefined),
	);
	const rows = await db
		.update(roleTemplates)
		.set({ ...changes, updatedAt: updatedAt ?? new Date().toISOString() })
		.where(and(eq(roleTemplates.id, id), eq(roleTemplates.orgId, orgId)))
		.returning();
	return rows[0];
}

/** Soft-archive: stamp archivedAt (+ updatedAt). Audit-preserving. */
export async function archiveRoleTemplate(
	db: DbClient,
	id: string,
	archivedAt: string,
	orgId?: string,
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const rows = await db
		.update(roleTemplates)
		.set({ archivedAt, updatedAt: archivedAt })
		.where(
			orgId === undefined
				? eq(roleTemplates.id, id)
				: and(eq(roleTemplates.id, id), eq(roleTemplates.orgId, orgId)),
		)
		.returning();
	return rows[0];
}

/** Undo `archiveRoleTemplate` for an org-owned template. */
export async function restoreRoleTemplate(
	db: DbClient,
	params: { id: string; orgId: string; now?: string },
): Promise<RoleTemplate | undefined> {
	const roleTemplates = coreTable(db, schemaRoleTemplates);
	const rows = await db
		.update(roleTemplates)
		.set({
			archivedAt: null,
			updatedAt: params.now ?? new Date().toISOString(),
		})
		.where(
			and(
				eq(roleTemplates.id, params.id),
				eq(roleTemplates.orgId, params.orgId),
			),
		)
		.returning();
	return rows[0];
}
