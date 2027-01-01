import { and, asc, desc, eq, getColumns, gt, or, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema-pg/tables/access";
import {
	osBlueprintRevisions,
	osBlueprints,
} from "../../schema-pg/tables/os-apps";
import type {
	NewOsBlueprintRevisionRow,
	NewOsBlueprintRow,
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "../../schema/os-blueprints";
import { prefixedColumns } from "../../utils/select";

export interface OsBlueprintScopeParams {
	organizationId: string;
	blueprintId: string;
}

export interface ListOsBlueprintsOptions {
	status?: OsBlueprintRow["status"];
	limit?: number;
}

export interface UpdateOsBlueprintPatch {
	name?: string;
	description?: string | null;
	status?: OsBlueprintRow["status"];
	visibility?: OsBlueprintRow["visibility"];
}

export interface CreateOsBlueprintRevisionParams {
	/** Caller-generated UUID for the new revision row. */
	id: string;
	organizationId: string;
	blueprintId: string;
	/** JSON string (`OsBlueprintDefinition`): declared gadgets plus the version-pinned `requirements` declaration. */
	definition: string;
	createdByKind: OsBlueprintRevisionRow["createdByKind"];
	createdById: string;
	/**
	 * Optimistic concurrency guard: when set, the write lands only if the
	 * blueprint's selected revision still equals this value. An unset or unknown
	 * pointer is treated as base revision 0.
	 */
	expectedRevision?: number;
}

export type CreateOsBlueprintRevisionResult =
	| { ok: true; revision: OsBlueprintRevisionRow }
	| { ok: false; reason: "blueprint_not_found" | "revision_conflict" };

export type PublishOsBlueprintRevisionResult =
	| { ok: true; blueprint: OsBlueprintRow }
	| { ok: false; reason: "revision_not_found" };

export type OsBlueprintVisibility = OsBlueprintRow["visibility"];

/** One cross-organization gallery listing row; nothing beyond these fields crosses the tenant boundary. */
export interface CatalogOsBlueprintListing {
	blueprint: OsBlueprintRow;
	/** The owning organization's display name. */
	organizationName: string;
	/** Gadget count declared by the current published revision's definition. */
	gadgetCount: number;
	/** Names of the first few declared gadgets, in declared order, for the card preview. */
	previewAppNames: string[];
	/** `published_at` of the current revision; null when the stamp is missing. */
	publishedAt: string | null;
}

/** How many app names a gallery card's preview shows. */
export const CATALOG_PREVIEW_APP_LIMIT = 6;

export interface CatalogOsBlueprintSource {
	blueprint: OsBlueprintRow;
	/** The owning organization's display name (for provenance). */
	organizationName: string;
}

export async function createOsBlueprint(
	db: DbQueryClient,
	blueprint: NewOsBlueprintRow,
): Promise<OsBlueprintRow> {
	const [row] = await db.insert(osBlueprints).values(blueprint).returning();
	if (!row) {
		throw new Error("OS blueprint insert returned no row");
	}
	return row;
}

export async function getOsBlueprint(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
): Promise<OsBlueprintRow | undefined> {
	const [row] = await db
		.select()
		.from(osBlueprints)
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.id, params.blueprintId),
			),
		)
		.limit(1);
	return row;
}

export async function listOsBlueprints(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsBlueprintsOptions = {},
): Promise<OsBlueprintRow[]> {
	const conditions = [eq(osBlueprints.organizationId, organizationId)];
	if (options.status) {
		conditions.push(eq(osBlueprints.status, options.status));
	}
	return db
		.select()
		.from(osBlueprints)
		.where(and(...conditions))
		.orderBy(asc(osBlueprints.name))
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500));
}

/** Only published own or shared revisions can supply workspace app starters. */
export function listOsBlueprintStarterCandidates(
	db: DbQueryClient,
	organizationId: string,
	limit: number,
	after?: string,
) {
	const definition = sql`${osBlueprintRevisions.definition}::jsonb`;
	return db
		.select({
			id: osBlueprints.id,
			name: osBlueprints.name,
			description: osBlueprints.description,
			own: sql<boolean>`${osBlueprints.organizationId} = ${organizationId}`.as(
				"is_own_blueprint",
			),
			lineage: sql<
				string | null
			>`case when ${osBlueprints.organizationId} = ${organizationId}
				then ${osBlueprints.lineage} else null end`.as("own_blueprint_lineage"),
			// Eligibility does not depend on runtime source files.
			definition: sql<string>`(${definition} #- '{gadgets,0,files}')::text`.as(
				"starter_definition",
			),
		})
		.from(osBlueprints)
		.innerJoin(
			osBlueprintRevisions,
			and(
				eq(osBlueprintRevisions.id, osBlueprints.currentRevisionId),
				eq(osBlueprintRevisions.blueprintId, osBlueprints.id),
				eq(osBlueprintRevisions.organizationId, osBlueprints.organizationId),
			),
		)
		.where(
			and(
				eq(osBlueprints.status, "published"),
				or(
					eq(osBlueprints.organizationId, organizationId),
					eq(osBlueprints.visibility, "catalog"),
				),
				sql`jsonb_typeof(${definition} -> 'gadgets') = 'array'`,
				sql`(${definition} -> 'gadgets' -> 0) is not null`,
				sql`(${definition} -> 'gadgets' -> 1) is null`,
				after ? gt(osBlueprints.id, after) : undefined,
			),
		)
		.orderBy(asc(osBlueprints.id))
		.limit(limit);
}

export async function updateOsBlueprint(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
	patch: UpdateOsBlueprintPatch,
): Promise<OsBlueprintRow | undefined> {
	const archivedFrom = sql`jsonb_build_object('status', ${osBlueprints.status}, 'visibility', ${osBlueprints.visibility})`;
	const [row] = await db
		.update(osBlueprints)
		.set({
			...patch,
			updatedAt: new Date().toISOString(),
			...(patch.status === "archived"
				? {
						archivedFrom: sql`case when ${osBlueprints.status} <> 'archived' then ${archivedFrom} else ${osBlueprints.archivedFrom} end`,
					}
				: {}),
		})
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.id, params.blueprintId),
			),
		)
		.returning();
	return row;
}

export async function restoreOsBlueprint(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
): Promise<OsBlueprintRow | undefined> {
	const [row] = await db
		.update(osBlueprints)
		.set({
			status: jsonRead(osBlueprints.archivedFrom, ["status"]),
			visibility: jsonRead(osBlueprints.archivedFrom, ["visibility"]),
			archivedFrom: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.id, params.blueprintId),
				eq(osBlueprints.status, "archived"),
				sql`${osBlueprints.archivedFrom} is not null`,
			),
		)
		.returning();
	return row;
}

export async function deleteOsBlueprint(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
): Promise<boolean> {
	const result = await db
		.delete(osBlueprints)
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.id, params.blueprintId),
			),
		)
		.returning({ id: osBlueprints.id });
	return result.length > 0;
}

export interface ImportOsBlueprintParams {
	/** New blueprint row with `currentRevisionId` preset to the revision's id. */
	blueprint: NewOsBlueprintRow;
	/** Revision-1 row whose id matches the preset pointer. */
	revision: NewOsBlueprintRevisionRow;
}

/**
 * Persist an imported blueprint and its revision 1 atomically.
 *
 * Both rows ride ONE `db.batch()`, which is one transaction, so a lost unique-name race fails the batch and leaves
 * nothing behind — never an empty blueprint with no revision. The caller maps
 * the violation to CONFLICT. `definition` must already be the serialization of a
 * PARSED definition; this statement owns storage, not validation.
 */
export async function importOsBlueprint(
	db: DbQueryClient,
	params: ImportOsBlueprintParams,
): Promise<{ blueprint: OsBlueprintRow; revision: OsBlueprintRevisionRow }> {
	const [blueprintRows, revisionRows] = await db.batch([
		db.insert(osBlueprints).values(params.blueprint).returning(),
		db.insert(osBlueprintRevisions).values(params.revision).returning(),
	]);
	const blueprint = blueprintRows[0];
	const revision = revisionRows[0];
	if (!blueprint || !revision) {
		throw new Error("OS blueprint import returned no row");
	}
	return { blueprint, revision };
}

export async function getOsBlueprintRevision(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<OsBlueprintRevisionRow | undefined> {
	const [row] = await db
		.select()
		.from(osBlueprintRevisions)
		.where(
			and(
				eq(osBlueprintRevisions.organizationId, params.organizationId),
				eq(osBlueprintRevisions.id, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

export async function listOsBlueprintRevisions(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
	options: { limit?: number } = {},
): Promise<OsBlueprintRevisionRow[]> {
	return db
		.select()
		.from(osBlueprintRevisions)
		.where(
			and(
				eq(osBlueprintRevisions.organizationId, params.organizationId),
				eq(osBlueprintRevisions.blueprintId, params.blueprintId),
			),
		)
		.orderBy(desc(osBlueprintRevisions.revision))
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
}

/**
 * Append the next blueprint revision and advance `current_revision_id`,
 * atomically, mirroring `createOsGadgetRevision`: one `db.batch()` that locks
 * the blueprint row and then runs an `INSERT ... SELECT` sourced from the blueprint row (existence +
 * tenant scope + optional expected-revision CAS all inside the statement). The
 * pointer update in the same statement selects the inserted row. A CAS miss is
 * a typed result, not a throw.
 */
export async function createOsBlueprintRevision(
	db: DbQueryClient,
	params: CreateOsBlueprintRevisionParams,
): Promise<CreateOsBlueprintRevisionResult> {
	const now = new Date().toISOString();
	const currentMaxRevision = sql<number>`coalesce((select max(${osBlueprintRevisions.revision}) from ${osBlueprintRevisions} where ${osBlueprintRevisions.blueprintId} = ${params.blueprintId} and ${osBlueprintRevisions.organizationId} = ${params.organizationId}), 0)`;
	const selectedRevision = sql<number>`coalesce((select ${osBlueprintRevisions.revision} from ${osBlueprintRevisions} where ${osBlueprintRevisions.id} = ${osBlueprints.currentRevisionId} and ${osBlueprintRevisions.blueprintId} = ${osBlueprints.id} and ${osBlueprintRevisions.organizationId} = ${osBlueprints.organizationId}), 0)`;
	const sourceConditions = [
		eq(osBlueprints.id, params.blueprintId),
		eq(osBlueprints.organizationId, params.organizationId),
	];
	if (params.expectedRevision !== undefined) {
		sourceConditions.push(
			sql`${selectedRevision} = ${params.expectedRevision}`,
		);
	}
	const insertRevision = db
		.insert(osBlueprintRevisions)
		.select(
			db
				.select({
					id: sql<string>`${params.id}`.as("id"),
					organizationId: sql<string>`${params.organizationId}`.as(
						"organization_id",
					),
					blueprintId: sql<string>`${params.blueprintId}`.as("blueprint_id"),
					revision: sql<number>`${currentMaxRevision} + 1`.as("revision"),
					definition: sql<string>`${params.definition}`.as("definition"),
					createdByKind: sql<
						OsBlueprintRevisionRow["createdByKind"]
					>`${params.createdByKind}`.as("created_by_kind"),
					createdById: sql<string>`${params.createdById}`.as("created_by_id"),
					createdAt: sql<string>`${now}`.as("created_at"),
					publishedAt: sql<string | null>`null`.as("published_at"),
				})
				.from(osBlueprints)
				.where(and(...sourceConditions)),
		)
		.returning();
	const inserted = db
		.$with("inserted", getColumns(osBlueprintRevisions))
		.as(insertRevision.getSQL());
	const advanced = db.$with("advanced", { id: osBlueprints.id }).as(
		db
			.update(osBlueprints)
			.set({ currentRevisionId: params.id, updatedAt: now })
			.from(inserted)
			.where(
				and(
					eq(osBlueprints.id, inserted.blueprintId),
					eq(osBlueprints.organizationId, inserted.organizationId),
				),
			)
			.returning({ id: osBlueprints.id })
			.getSQL(),
	);
	const lockQuery = db
		.select({ id: osBlueprints.id })
		.from(osBlueprints)
		.where(
			and(
				eq(osBlueprints.id, params.blueprintId),
				eq(osBlueprints.organizationId, params.organizationId),
			),
		);
	const lock = (
		lockQuery as typeof lockQuery & {
			for(strength: "update"): typeof lockQuery;
		}
	).for("update");
	const [, revisions] = await db.batch([
		lock,
		db.with(inserted, advanced).select().from(inserted),
	]);
	if (revisions[0]) return { ok: true, revision: revisions[0] };
	const blueprint = await getOsBlueprint(db, params);
	return {
		ok: false,
		reason: blueprint ? "revision_conflict" : "blueprint_not_found",
	};
}

/**
 * Mark one revision published and move the blueprint to `published` with its
 * pointer on that revision, in one statement behind a lock on the blueprint
 * row. The blueprint update reads the stamped revision, so it applies only when the revision exists in this organization under this blueprint.
 */
export async function publishOsBlueprintRevision(
	db: DbQueryClient,
	params: {
		organizationId: string;
		blueprintId: string;
		revisionId: string;
	},
): Promise<PublishOsBlueprintRevisionResult> {
	const now = new Date().toISOString();
	const stampRevision = db
		.update(osBlueprintRevisions)
		.set({ publishedAt: now })
		.where(
			and(
				eq(osBlueprintRevisions.organizationId, params.organizationId),
				eq(osBlueprintRevisions.blueprintId, params.blueprintId),
				eq(osBlueprintRevisions.id, params.revisionId),
			),
		);
	const stamped = db
		.$with("stamped", getColumns(osBlueprintRevisions))
		.as(stampRevision.returning().getSQL());
	const write = db
		.with(stamped)
		.update(osBlueprints)
		.set({
			status: "published",
			currentRevisionId: params.revisionId,
			updatedAt: now,
		})
		.from(stamped)
		.where(
			and(
				eq(osBlueprints.id, stamped.blueprintId),
				eq(osBlueprints.organizationId, stamped.organizationId),
			),
		)
		.returning();
	const lockQuery = db
		.select({ id: osBlueprints.id })
		.from(osBlueprints)
		.where(
			and(
				eq(osBlueprints.id, params.blueprintId),
				eq(osBlueprints.organizationId, params.organizationId),
			),
		);
	const lock = (
		lockQuery as typeof lockQuery & {
			for(strength: "update"): typeof lockQuery;
		}
	).for("update");
	const [, blueprints] = await db.batch([lock, write]);
	return blueprints[0]
		? { ok: true, blueprint: blueprints[0] }
		: { ok: false, reason: "revision_not_found" };
}

/**
 * Set catalog visibility on one blueprint, tenant-scoped. Lifecycle gating
 * (only a published blueprint may change visibility) belongs to the caller —
 * this statement owns only the tenant-bound write.
 */
export async function setOsBlueprintVisibility(
	db: DbQueryClient,
	params: OsBlueprintScopeParams,
	visibility: OsBlueprintVisibility,
): Promise<OsBlueprintRow | undefined> {
	const [row] = await db
		.update(osBlueprints)
		.set({ visibility, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.id, params.blueprintId),
			),
		)
		.returning();
	return row;
}

/**
 * The cross-organization blueprint gallery: catalog-visible AND published
 * blueprints only, joined with the owning organization's display name and the
 * current revision's declared gadget count. Deliberately NOT tenant-scoped —
 * every selected field is safe to show to any authenticated tenant.
 *
 * The join select uses `prefixedColumns` plus explicit aliases so no two
 * output columns share a name (the batch-composition rule).
 */
export async function listCatalogOsBlueprints(
	db: DbQueryClient,
	options: { limit?: number } = {},
): Promise<CatalogOsBlueprintListing[]> {
	const gadgets = sql`${osBlueprintRevisions.definition}::jsonb -> 'gadgets'`;
	const gadgetArray = sql`CASE WHEN jsonb_typeof(${gadgets}) = 'array' THEN ${gadgets} ELSE '[]'::jsonb END`;
	const gadgetCount = sql<number>`jsonb_array_length(${gadgetArray})`;
	const previewAppNames = sql<string>`(SELECT coalesce(jsonb_agg(preview.name ORDER BY preview.ordinal), '[]'::jsonb)::text
			FROM (SELECT gadget.value -> 'name' AS name, gadget.ordinal
				FROM jsonb_array_elements(${gadgetArray}) WITH ORDINALITY AS gadget(value, ordinal)
				ORDER BY gadget.ordinal LIMIT ${CATALOG_PREVIEW_APP_LIMIT}) AS preview)`;
	const rows = await db
		.select({
			blueprint: prefixedColumns(osBlueprints, "blueprint"),
			organizationName: sql<string>`${organizations.name}`.as(
				"organization_name",
			),
			gadgetCount: gadgetCount.as("gadget_count"),
			previewAppNames: previewAppNames.as("preview_app_names"),
			publishedAt: sql<string | null>`${osBlueprintRevisions.publishedAt}`.as(
				"revision_published_at",
			),
		})
		.from(osBlueprints)
		.innerJoin(organizations, eq(organizations.id, osBlueprints.organizationId))
		.innerJoin(
			osBlueprintRevisions,
			and(
				eq(osBlueprintRevisions.id, osBlueprints.currentRevisionId),
				eq(osBlueprintRevisions.blueprintId, osBlueprints.id),
				eq(osBlueprintRevisions.organizationId, osBlueprints.organizationId),
			),
		)
		.where(
			and(
				eq(osBlueprints.visibility, "catalog"),
				eq(osBlueprints.status, "published"),
			),
		)
		.orderBy(desc(osBlueprints.updatedAt), asc(osBlueprints.id))
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
	return rows.map((row) => ({
		...row,
		previewAppNames: (JSON.parse(row.previewAppNames) as unknown[]).filter(
			(name): name is string => typeof name === "string",
		),
	}));
}

/**
 * Resolve one blueprint across organizations, but ONLY when its owning
 * organization explicitly published it to the catalog: the
 * `visibility = 'catalog' AND status = 'published'` predicate is the tenant
 * boundary here, so a private blueprint from another organization resolves to
 * `undefined` exactly like a nonexistent id.
 */
export async function getCatalogOsBlueprint(
	db: DbQueryClient,
	blueprintId: string,
): Promise<CatalogOsBlueprintSource | undefined> {
	const [row] = await db
		.select({
			blueprint: prefixedColumns(osBlueprints, "blueprint"),
			organizationName: sql<string>`${organizations.name}`.as(
				"organization_name",
			),
		})
		.from(osBlueprints)
		.innerJoin(organizations, eq(organizations.id, osBlueprints.organizationId))
		.where(
			and(
				eq(osBlueprints.id, blueprintId),
				eq(osBlueprints.visibility, "catalog"),
				eq(osBlueprints.status, "published"),
			),
		)
		.limit(1);
	return row;
}

// A gallery import's blueprint copy is NOT written here: it rides the same
// `db.batch()` as the workspace it instantiates (`instantiateOsBlueprint`'s
// `blueprintCopy`), so a lost workspace-name race can no longer leave an orphan
// blueprint committed in the importing organization.

/**
 * Add a catalog blueprint to the gallery's Featured set, or take it out.
 * Platform curation, deliberately NOT tenant-scoped: the
 * `visibility = 'catalog' AND status = 'published'` predicate is the boundary,
 * so a private or unpublished blueprint resolves to `undefined` exactly like a
 * missing id. Featuring an already-featured blueprint keeps its first stamp.
 */
export async function setCatalogOsBlueprintFeatured(
	db: DbQueryClient,
	blueprintId: string,
	featured: boolean,
): Promise<OsBlueprintRow | undefined> {
	const [row] = await db
		.update(osBlueprints)
		.set({
			featuredAt: featured
				? sql`coalesce(${osBlueprints.featuredAt}, ${new Date().toISOString()})`
				: null,
		})
		.where(
			and(
				eq(osBlueprints.id, blueprintId),
				eq(osBlueprints.visibility, "catalog"),
				eq(osBlueprints.status, "published"),
			),
		)
		.returning();
	return row;
}

/** The blueprint that already holds `name` in the organization, if any. */
export async function findOsBlueprintIdByName(
	db: DbQueryClient,
	params: { organizationId: string; name: string },
): Promise<string | null> {
	const [row] = await db
		.select({ id: osBlueprints.id })
		.from(osBlueprints)
		.where(
			and(
				eq(osBlueprints.organizationId, params.organizationId),
				eq(osBlueprints.name, params.name),
			),
		)
		.limit(1);
	return row?.id ?? null;
}
