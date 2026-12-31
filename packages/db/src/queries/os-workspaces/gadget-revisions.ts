import { and, eq, getColumns, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetRevisions,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import type { OsGadgetRevisionRow } from "../../schema/os-gadgets";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import { osGadgetCodeSha256 } from "./gadget-code";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import {
	getOsGadgetCode,
	getOsGadgetCodeHash,
	getOsGadgetRevision,
	listOsGadgetRevisions,
	listOsGadgetRevisionsByIds,
} from "./gadget-revision-reads";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import { getOsGadget } from "./gadgets";

export {
	getOsGadgetCode,
	getOsGadgetCodeHash,
	getOsGadgetRevision,
	listOsGadgetRevisions,
	listOsGadgetRevisionsByIds,
};

export interface CreateOsGadgetRevisionParams {
	/** Caller-generated UUID for the new revision row. */
	id: string;
	organizationId: string;
	gadgetId: string;
	/** JSON string: declared capabilities, entry, notes. */
	manifest: string;
	sourceArtifactRef?: string | null;
	/** One plain sentence for the app's Version history. */
	note?: string;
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

/**
 * Append the next gadget revision and advance `current_revision_id`, atomically.
 *
 * The whole operation is one `db.batch()`:
 *
 * 1. `INSERT ... SELECT` sourced from the gadget row itself — the insert lands
 *    only when the gadget exists in this organization, computes the revision as
 *    `max(revision) + 1` inside the statement, and (when `expectedRevision` is
 *    given) only when the current highest revision still matches it.
 * 2. The pointer and code writes select the revision just inserted. The batch
 *    first locks the gadget row to serialize revision writers.
 *
 * A CAS miss is a typed result, not a throw.
 */
export async function createOsGadgetRevision(
	db: DbQueryClient,
	params: CreateOsGadgetRevisionParams,
): Promise<CreateOsGadgetRevisionResult> {
	assertOsGadgetManifestRenders(params.manifest);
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
					note: sql<string | null>`${params.note ?? null}`.as("note"),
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
		.select({ id: osGadgets.id, workspaceId: osGadgets.workspaceId })
		.from(osGadgets)
		.where(
			and(
				eq(osGadgets.id, params.gadgetId),
				eq(osGadgets.organizationId, params.organizationId),
			),
		);
	// The shared client type is SQLite; the builder is Postgres at run time.
	const lock = (
		lockQuery as typeof lockQuery & {
			for(strength: "update"): typeof lockQuery;
		}
	).for("update");
	const [lockedRows, revisionRows] = await db.batch([lock, write]);
	const revision = revisionRows[0];
	if (revision) {
		await announceOsWorkspaceChange(db, lockedRows[0]?.workspaceId, "files");
		return { ok: true, revision };
	}
	const gadget = await getOsGadget(db, params);
	return {
		ok: false,
		reason: gadget ? "revision_conflict" : "gadget_not_found",
	};
}
