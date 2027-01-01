import { and, desc, eq, getColumns, isNotNull, ne, sql } from "drizzle-orm";
import {
	type OsOutputRevisionRow,
	type OsOutputRow,
	osOutputRevisions,
	osOutputs,
} from "../../tenant-store/outputs-schema";
import { mergeOsOutputAccessEnvelopes } from "../../utils/os-output-access-envelope";
import * as operations from "./os-output-revision-operations";
import type { OsOutputScopeParams } from "./os-outputs";
import type { TenantStoreDb } from "./tenant-store";

/**
 * Tenant-plane revision append. `content` is absent by design: the body the
 * caller uploaded to R2 is described by `bodyR2Key`, `contentSha256`, and
 * `contentBytes`, all three required because this layer never sees the bytes.
 */
export interface CreateOsOutputRevisionParams {
	/** Caller-generated UUID for the new revision row. */
	id: string;
	organizationId: string;
	outputId: string;
	/** R2 object key holding the immutable body. */
	bodyR2Key: string;
	/** Hex SHA-256 of the exact R2 bytes, computed by the uploader. */
	contentSha256: string;
	/** Byte size of the R2 object. */
	contentBytes: number;
	note?: string | null;
	/** An earlier revision this review records. It must still exist at commit. */
	reviewedRevisionId?: string;
	suggestionsOnly?: boolean;
	createdByKind: OsOutputRevisionRow["createdByKind"];
	createdById: string;
	/** Producer lineage forwarded by the workflow bridge; null for human edits. */
	skillRunId?: string | null;
	skillId?: string | null;
	/** The agent turn that made this edit on a person's behalf; null otherwise. */
	agentTurnId?: string | null;
	/** JSON OsDerivedAccessEnvelope; null is legacy/unverifiable. */
	accessEnvelope?: string | null;
	/**
	 * Additional caller precondition: when set, the captured current revision
	 * must also equal this value. Every append is independently CAS-fenced on
	 * the exact base revision whose access envelope it inherits.
	 */
	expectedRevision?: number;
}

export type CreateOsOutputRevisionResult =
	| { ok: true; output: OsOutputRow; revision: OsOutputRevisionRow }
	| { ok: false; reason: "output_not_found" | "revision_conflict" };

export async function getOsOutputRevision(
	db: TenantStoreDb,
	params: { organizationId: string; revisionId: string },
): Promise<OsOutputRevisionRow | undefined> {
	const [row] = await db
		.select()
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.id, params.revisionId),
			),
		)
		.limit(1);
	return row;
}

/** Resolve one immutable revision by its per-output display number. */
export async function getOsOutputRevisionByNumber(
	db: TenantStoreDb,
	params: { organizationId: string; outputId: string; revision: number },
): Promise<OsOutputRevisionRow | undefined> {
	const [row] = await db
		.select()
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.outputId, params.outputId),
				eq(osOutputRevisions.revision, params.revision),
			),
		)
		.limit(1);
	return row;
}

/**
 * Replace a revision's storage representation during image or sheet migration.
 * The fence is the digest of the body the revision had.
 */
export async function replaceOsOutputRevisionBody(
	db: TenantStoreDb,
	params: {
		organizationId: string;
		revisionId: string;
		previousSha256: string;
		bodyR2Key: string;
		contentSha256: string;
		contentBytes: number;
	},
): Promise<boolean> {
	const changed = await db
		.update(osOutputRevisions)
		.set({
			bodyR2Key: params.bodyR2Key,
			contentSha256: params.contentSha256,
			contentBytes: params.contentBytes,
			content: "",
		})
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.id, params.revisionId),
				eq(osOutputRevisions.contentSha256, params.previousSha256),
			),
		)
		.returning({ id: osOutputRevisions.id });
	return changed.length === 1;
}

/** Revisions whose body still sits in the row, as local demo files arrive. */
export async function listInlineOsOutputRevisions(
	db: TenantStoreDb,
	params: { organizationId: string },
): Promise<Array<{ id: string; content: string }>> {
	return db
		.select({ id: osOutputRevisions.id, content: osOutputRevisions.content })
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				ne(osOutputRevisions.content, ""),
			),
		);
}

/** Points a revision at its stored body and empties the inline copy. */
export async function replaceInlineOsOutputRevisionBody(
	db: TenantStoreDb,
	params: {
		organizationId: string;
		revisionId: string;
		bodyR2Key: string;
		contentSha256: string;
		contentBytes: number;
	},
): Promise<void> {
	await db
		.update(osOutputRevisions)
		.set({
			bodyR2Key: params.bodyR2Key,
			contentSha256: params.contentSha256,
			contentBytes: params.contentBytes,
			content: "",
		})
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.id, params.revisionId),
				ne(osOutputRevisions.content, ""),
			),
		);
}

export type OsOutputRevisionMetadataRow = Omit<OsOutputRevisionRow, "content">;

export async function nameOsOutputRevision(
	db: TenantStoreDb,
	params: OsOutputScopeParams & { revisionId: string; name: string },
): Promise<boolean> {
	const changed = await db
		.update(osOutputRevisions)
		.set({ versionName: params.name })
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.outputId, params.outputId),
				eq(osOutputRevisions.id, params.revisionId),
			),
		)
		.returning({ id: osOutputRevisions.id });
	return changed.length === 1;
}

export async function listOsOutputRevisions(
	db: TenantStoreDb,
	params: OsOutputScopeParams,
	options: {
		limit?: number;
		beforeRevision?: number;
		namedOnly?: boolean;
	} = {},
): Promise<OsOutputRevisionMetadataRow[]> {
	const { content: _content, ...metadata } = getColumns(osOutputRevisions);
	return db
		.select(metadata)
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.outputId, params.outputId),
				options.namedOnly
					? isNotNull(osOutputRevisions.versionName)
					: undefined,
				options.beforeRevision
					? sql`${osOutputRevisions.revision}<${options.beforeRevision}`
					: undefined,
			),
		)
		.orderBy(desc(osOutputRevisions.revision))
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
}

/**
 * Append the next output revision and advance `current_revision_id`,
 * atomically in one `transactionSync`. The existence check, tenant scope,
 * expectedRevision CAS, and the no-op digest shortcut all resolve inside the
 * transaction — the DO serializes the whole callback, so the read fence the
 * platform plane approximates with a batch is exact here. A CAS miss is a
 * typed result, not a throw.
 */
export async function createOsOutputRevision(
	db: TenantStoreDb,
	params: CreateOsOutputRevisionParams,
): Promise<CreateOsOutputRevisionResult> {
	const now = new Date().toISOString();
	return db.transaction((tx): CreateOsOutputRevisionResult => {
		const [base] = tx
			.select({
				id: osOutputRevisions.id,
				revision: osOutputRevisions.revision,
				accessEnvelope: osOutputRevisions.accessEnvelope,
				contentSha256: osOutputRevisions.contentSha256,
			})
			.from(osOutputs)
			.innerJoin(
				osOutputRevisions,
				and(
					eq(osOutputRevisions.id, osOutputs.currentRevisionId),
					eq(osOutputRevisions.organizationId, params.organizationId),
					eq(osOutputRevisions.outputId, osOutputs.id),
				),
			)
			.where(
				and(
					eq(osOutputs.id, params.outputId),
					eq(osOutputs.organizationId, params.organizationId),
				),
			)
			.limit(1)
			.all();
		if (!base) return { ok: false, reason: "output_not_found" };
		if (
			params.expectedRevision !== undefined &&
			params.expectedRevision !== base.revision
		) {
			return { ok: false, reason: "revision_conflict" };
		}
		if (params.reviewedRevisionId) {
			const reviewed = tx
				.select({ revision: osOutputRevisions.revision })
				.from(osOutputRevisions)
				.where(
					and(
						eq(osOutputRevisions.id, params.reviewedRevisionId),
						eq(osOutputRevisions.organizationId, params.organizationId),
						eq(osOutputRevisions.outputId, params.outputId),
					),
				)
				.get();
			if (
				!reviewed ||
				reviewed.revision >= base.revision ||
				!params.note?.startsWith(
					`Comparison review: version ${reviewed.revision} against version ${base.revision}\n`,
				)
			)
				return { ok: false, reason: "revision_conflict" };
		}
		const accessEnvelope = mergeOsOutputAccessEnvelopes(
			base.accessEnvelope,
			params.accessEnvelope,
		);
		// A save that changes nothing returns the current revision instead of
		// storing another pointer at the same R2 bytes.
		if (
			!params.reviewedRevisionId &&
			base.contentSha256 === params.contentSha256 &&
			(accessEnvelope ?? null) === (base.accessEnvelope ?? null)
		) {
			const [current] = tx
				.select()
				.from(osOutputRevisions)
				.where(
					and(
						eq(osOutputRevisions.organizationId, params.organizationId),
						eq(osOutputRevisions.id, base.id),
					),
				)
				.limit(1)
				.all();
			if (current) {
				const [output] = tx
					.select()
					.from(osOutputs)
					.where(
						and(
							eq(osOutputs.organizationId, params.organizationId),
							eq(osOutputs.id, params.outputId),
						),
					)
					.limit(1)
					.all();
				if (output) return { ok: true, output, revision: current };
			}
		}
		const currentMaxRevision = sql<number>`coalesce((select max(${osOutputRevisions.revision}) from ${osOutputRevisions} where ${osOutputRevisions.outputId} = ${params.outputId}), 0)`;
		const sourceConditions = [
			eq(osOutputs.id, params.outputId),
			eq(osOutputs.organizationId, params.organizationId),
			eq(osOutputs.currentRevisionId, base.id),
			sql`${currentMaxRevision} = ${base.revision}`,
		];
		const revisionRows = tx
			.insert(osOutputRevisions)
			.select(
				tx
					.select({
						id: sql<string>`${params.id}`.as("id"),
						organizationId: sql<string>`${params.organizationId}`.as(
							"organization_id",
						),
						outputId: sql<string>`${params.outputId}`.as("output_id"),
						revision: sql<number>`${currentMaxRevision} + 1`.as("revision"),
						content: sql<string>`${""}`.as("content"),
						note: sql<string | null>`${params.note ?? null}`.as("note"),
						createdByKind: sql<
							OsOutputRevisionRow["createdByKind"]
						>`${params.createdByKind}`.as("created_by_kind"),
						createdById: sql<string>`${params.createdById}`.as("created_by_id"),
						createdAt: sql<string>`${now}`.as("created_at"),
						skillRunId: sql<string | null>`${params.skillRunId ?? null}`.as(
							"skill_run_id",
						),
						skillId: sql<string | null>`${params.skillId ?? null}`.as(
							"skill_id",
						),
						agentTurnId: sql<string | null>`${params.agentTurnId ?? null}`.as(
							"agent_turn_id",
						),
						accessEnvelope: sql<string | null>`${accessEnvelope}`.as(
							"access_envelope",
						),
						contentSha256: sql<string | null>`${params.contentSha256}`.as(
							"content_sha256",
						),
						contentBytes: sql<number | null>`${params.contentBytes}`.as(
							"content_bytes",
						),
						bodyR2Key: sql<string | null>`${params.bodyR2Key}`.as(
							"body_r2_key",
						),
						suggestionsOnly: sql<
							number | null
						>`${params.suggestionsOnly ? 1 : null}`.as("suggestions_only"),
					})
					.from(osOutputs)
					.where(and(...sourceConditions)),
			)
			.returning()
			.all();
		const revision = revisionRows[0];
		if (!revision) {
			const [output] = tx
				.select()
				.from(osOutputs)
				.where(
					and(
						eq(osOutputs.id, params.outputId),
						eq(osOutputs.organizationId, params.organizationId),
					),
				)
				.limit(1)
				.all();
			return {
				ok: false,
				reason: output ? "revision_conflict" : "output_not_found",
			};
		}
		const [output] = tx
			.update(osOutputs)
			.set({ currentRevisionId: params.id, updatedAt: now })
			.where(
				and(
					eq(osOutputs.id, params.outputId),
					eq(osOutputs.organizationId, params.organizationId),
					sql`changes() = 1`,
				),
			)
			.returning()
			.all();
		if (!output)
			throw new Error("Could not advance the workspace output revision");
		return { ok: true, output, revision };
	});
}

export type OutputTransferSnapshot = operations.OutputTransferSnapshot;
export const snapshotOutput = operations.snapshotOutput;
export const importOutput = operations.importOutput;
export const referencedOutputBodyKeys = operations.referencedOutputBodyKeys;
export const thinOsOutputRevisions = operations.thinOsOutputRevisions;
export const mergeOsOutputProposal = operations.mergeOsOutputProposal;
export const purgeWorkspaceDocuments = operations.purgeWorkspaceDocuments;
