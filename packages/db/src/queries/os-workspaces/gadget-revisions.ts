import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { and, desc, eq, getColumns, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OsGadgetCodeRow,
	type OsGadgetRevisionRow,
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../../schema/os-workspaces";
import {
	buildOsGadgetRevisionCodeStatements,
	osGadgetCodeSha256,
} from "./gadget-code";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import { getOsGadget, type OsGadgetScopeParams } from "./gadgets";

export interface CreateOsGadgetRevisionParams {
	/** Caller-generated UUID for the new revision row. */
	id: string;
	organizationId: string;
	gadgetId: string;
	/** JSON string: declared capabilities, entry, notes. */
	manifest: string;
	sourceArtifactRef?: string | null;
	sourceBlueprintRevisionId?: string;
	createdByKind: OsGadgetRevisionRow["createdByKind"];
	createdById: string;
	/**
	 * Optimistic concurrency guard: when set, the write lands only if the
	 * gadget's highest revision still equals this value.
	 */
	expectedRevision?: number;
	/**
	 * Source files of a runtime app, recorded in the same batch as the
	 * revision; omitted for apps that carry no code.
	 */
	code?: { files: string; codeLength: number };
}

export type CreateOsGadgetRevisionResult =
	| { ok: true; revision: OsGadgetRevisionRow }
	| { ok: false; reason: "gadget_not_found" | "revision_conflict" };

export async function getOsGadgetRevision(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<OsGadgetRevisionRow | undefined> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const [row] = await db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, params.organizationId),
				eq(osGadgetRevisions.id, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

/** Several revisions of one organization in a single query, keyed by revision id. */
export async function listOsGadgetRevisionsByIds(
	db: DbQueryClient,
	params: { organizationId: string; revisionIds: string[] },
): Promise<Map<string, OsGadgetRevisionRow>> {
	if (params.revisionIds.length === 0) return new Map();
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const rows = await db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				// Unary plus keeps SQLite on the primary key instead of the org index.
				sql`${sqliteIndexHint(db, osGadgetRevisions.organizationId)} = ${params.organizationId}`,
				// bound-params: callers pass at most one revision id per listed gadget (limit 50)
				inArray(osGadgetRevisions.id, params.revisionIds),
			),
		);
	return new Map(rows.map((row) => [row.id, row]));
}

/**
 * The source files recorded with one revision; undefined when it carries no
 * code. The files come from the shared blob the row points at.
 */
export async function getOsGadgetCode(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<OsGadgetCodeRow | undefined> {
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	const [row] = await db
		.select({
			revisionId: osGadgetCode.revisionId,
			organizationId: osGadgetCode.organizationId,
			gadgetId: osGadgetCode.gadgetId,
			codeLength: osGadgetCode.codeLength,
			createdAt: osGadgetCode.createdAt,
			filesSha256: osGadgetCode.filesSha256,
			blobFiles: sql<string | null>`${osGadgetCodeBlobs.files}`.as(
				"blob_files",
			),
		})
		.from(osGadgetCode)
		.leftJoin(
			osGadgetCodeBlobs,
			and(
				eq(osGadgetCodeBlobs.organizationId, osGadgetCode.organizationId),
				eq(osGadgetCodeBlobs.sha256, osGadgetCode.filesSha256),
			),
		)
		.where(
			and(
				eq(osGadgetCode.organizationId, params.organizationId),
				eq(osGadgetCode.revisionId, params.revisionId),
			),
		)
		.limit(1);
	if (!row) return undefined;
	const { blobFiles, ...code } = row;
	if (blobFiles === null)
		throw new Error(`Gadget code files are missing for ${code.revisionId}`);
	return { ...code, files: blobFiles };
}

/**
 * The hash of one revision's files without the files themselves, so a caller
 * that already holds that content skips the large read. Null for a row
 * written before the files were shared: it has no stored hash.
 */
export async function getOsGadgetCodeHash(
	db: DbQueryClient,
	params: { organizationId: string; revisionId: string },
): Promise<
	| {
			gadgetId: string;
			filesSha256: string | null;
			codeLength: number;
			createdAt: string;
	  }
	| undefined
> {
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const [row] = await db
		.select({
			gadgetId: osGadgetCode.gadgetId,
			filesSha256: osGadgetCode.filesSha256,
			codeLength: osGadgetCode.codeLength,
			createdAt: osGadgetCode.createdAt,
		})
		.from(osGadgetCode)
		.where(
			and(
				eq(osGadgetCode.organizationId, params.organizationId),
				eq(osGadgetCode.revisionId, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

export async function listOsGadgetRevisions(
	db: DbQueryClient,
	params: OsGadgetScopeParams,
	options: { limit?: number } = {},
): Promise<OsGadgetRevisionRow[]> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	return db
		.select()
		.from(osGadgetRevisions)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, params.organizationId),
				eq(osGadgetRevisions.gadgetId, params.gadgetId),
			),
		)
		.orderBy(desc(osGadgetRevisions.revision))
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
}

/**
 * Append the next gadget revision and advance `current_revision_id`, atomically.
 *
 * D1 has no `db.transaction()`; the whole operation is one `db.batch()`:
 *
 * 1. `INSERT ... SELECT` sourced from the gadget row itself — the insert lands
 *    only when the gadget exists in this organization, computes the revision as
 *    `max(revision) + 1` inside the statement, and (when `expectedRevision` is
 *    given) only when the current highest revision still matches it.
 * 2. The pointer and code writes select the revision just inserted. Postgres
 *    first locks the gadget row in that same batch to serialize revision writers.
 *
 * A CAS miss is a typed result, not a throw.
 */
export async function createOsGadgetRevision(
	db: DbQueryClient,
	params: CreateOsGadgetRevisionParams,
): Promise<CreateOsGadgetRevisionResult> {
	assertOsGadgetManifestRenders(params.manifest);
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const now = new Date().toISOString();
	const currentMaxRevision = sql<number>`coalesce((select max(${osGadgetRevisions.revision}) from ${osGadgetRevisions} where ${osGadgetRevisions.gadgetId} = ${params.gadgetId}), 0)`;
	const sourceConditions = [
		eq(osGadgets.id, params.gadgetId),
		eq(osGadgets.organizationId, params.organizationId),
	];
	if (params.expectedRevision !== undefined) {
		sourceConditions.push(
			sql`${currentMaxRevision} = ${params.expectedRevision}`,
		);
	}
	const insertRevision = db
		.insert(osGadgetRevisions)
		.select(
			db
				.select({
					id: sql<string>`${params.id}`.as("id"),
					organizationId: sql<string>`${params.organizationId}`.as(
						"organization_id",
					),
					gadgetId: sql<string>`${params.gadgetId}`.as("gadget_id"),
					revision: sql<number>`${currentMaxRevision} + 1`.as("revision"),
					manifest: sql<string>`${params.manifest}`.as("manifest"),
					sourceArtifactRef: sql<
						string | null
					>`${params.sourceArtifactRef ?? null}`.as("source_artifact_ref"),
					createdByKind: sql<
						OsGadgetRevisionRow["createdByKind"]
					>`${params.createdByKind}`.as("created_by_kind"),
					createdById: sql<string>`${params.createdById}`.as("created_by_id"),
					createdAt: sql<string>`${now}`.as("created_at"),
				})
				.from(osGadgets)
				.where(and(...sourceConditions)),
		)
		.returning();
	if (coreStore(db) === "postgres") {
		const osGadgetCode = coreTable(db, d1OsGadgetCode);
		const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
		const codeHash = params.code
			? await osGadgetCodeSha256(params.code.files)
			: null;
		const inserted = db
			.$with("inserted", getColumns(osGadgetRevisions))
			.as(insertRevision.getSQL());
		const advanced = db.$with("advanced", { id: osGadgets.id }).as(
			db
				.update(osGadgets)
				.set({
					currentRevisionId: params.id,
					hasRuntimeTriggers: osGadgetHasRuntimeTriggers(params.manifest),
					hasWorkNavigation: osGadgetHasWorkNavigation(params.manifest),
					updatedAt: now,
					...(params.sourceBlueprintRevisionId
						? { sourceBlueprintRevisionId: params.sourceBlueprintRevisionId }
						: {}),
				})
				.from(inserted)
				.where(
					and(
						eq(osGadgets.id, inserted.gadgetId),
						eq(osGadgets.organizationId, inserted.organizationId),
					),
				)
				.returning({ id: osGadgets.id })
				.getSQL(),
		);
		const codeCtes = params.code
			? [
					db.$with("blobs", { sha256: osGadgetCodeBlobs.sha256 }).as(
						db
							.insert(osGadgetCodeBlobs)
							.select(
								db
									.select({
										organizationId: inserted.organizationId,
										sha256: sql<string>`${codeHash}`.as("sha256"),
										files: sql<string>`${params.code.files}`.as("files"),
										codeLength: sql<number>`${params.code.codeLength}`.as(
											"code_length",
										),
										createdAt: sql<string>`${now}`.as("created_at"),
									})
									.from(inserted),
							)
							.onConflictDoNothing()
							.returning({ sha256: osGadgetCodeBlobs.sha256 })
							.getSQL(),
					),
					db.$with("code", { revisionId: osGadgetCode.revisionId }).as(
						db
							.insert(osGadgetCode)
							.select(
								db
									.select({
										revisionId: inserted.id,
										organizationId: inserted.organizationId,
										gadgetId: inserted.gadgetId,
										files: sql<string>`''`.as("files"),
										codeLength: sql<number>`${params.code.codeLength}`.as(
											"code_length",
										),
										createdAt: sql<string>`${now}`.as("created_at"),
										filesSha256: sql<string>`${codeHash}`.as("files_sha256"),
									})
									.from(inserted),
							)
							.returning({ revisionId: osGadgetCode.revisionId })
							.getSQL(),
					),
				]
			: [];
		// Only this statement's inserted rows may advance pointers or write code;
		// finding an older row with the same id is not proof that this CAS won.
		const write = db
			.with(inserted, advanced, ...codeCtes)
			.select()
			.from(inserted);
		const lockQuery = db
			.select({ id: osGadgets.id })
			.from(osGadgets)
			.where(
				and(
					eq(osGadgets.id, params.gadgetId),
					eq(osGadgets.organizationId, params.organizationId),
				),
			);
		// The shared boundary retains SQLite types; this branch is a native Pg builder.
		const lock = (
			lockQuery as typeof lockQuery & {
				for(strength: "update"): typeof lockQuery;
			}
		).for("update");
		const [, revisionRows] = await db.batch([lock, write]);
		const revision = revisionRows[0];
		if (revision) return { ok: true, revision };
		const gadget = await getOsGadget(db, params);
		return {
			ok: false,
			reason: gadget ? "revision_conflict" : "gadget_not_found",
		};
	}
	const advancePointer = db
		.update(osGadgets)
		.set({
			currentRevisionId: params.id,
			hasRuntimeTriggers: osGadgetHasRuntimeTriggers(params.manifest),
			hasWorkNavigation: osGadgetHasWorkNavigation(params.manifest),
			updatedAt: now,
			...(params.sourceBlueprintRevisionId
				? { sourceBlueprintRevisionId: params.sourceBlueprintRevisionId }
				: {}),
		})
		.where(
			and(
				eq(osGadgets.id, params.gadgetId),
				eq(osGadgets.organizationId, params.organizationId),
				sql`changes() = 1`,
			),
		);
	// The code statements select from the revision just written, so they land
	// only when the guarded revision insert did: one batch, no half-recorded app.
	const codeStatements = params.code
		? buildOsGadgetRevisionCodeStatements(db, {
				...params.code,
				revisionId: params.id,
				sha256: await osGadgetCodeSha256(params.code.files),
				createdAt: now,
				guardD1PreviousWrite: true,
			})
		: null;
	const writes = codeStatements
		? ([insertRevision, advancePointer, ...codeStatements] as const)
		: ([insertRevision, advancePointer] as const);
	const revisionRows = (await db.batch(writes))[0];
	const revision = revisionRows[0];
	if (revision) {
		return { ok: true, revision };
	}
	const gadget = await getOsGadget(db, {
		organizationId: params.organizationId,
		gadgetId: params.gadgetId,
	});
	return {
		ok: false,
		reason: gadget ? "revision_conflict" : "gadget_not_found",
	};
}
