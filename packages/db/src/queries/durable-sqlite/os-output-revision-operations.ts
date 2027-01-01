import { and, eq, inArray, sql } from "drizzle-orm";
import { osWorkspaceResources } from "../../schema/os-workspaces";
import {
	type OsOutputRevisionRow,
	type OsOutputRow,
	osOutputRevisions,
	osOutputs,
} from "../../tenant-store/outputs-schema";
import { mergeOsOutputAccessEnvelopes } from "../../utils/os-output-access-envelope";
import type { CommitCollaborationOutputParams } from "../os-workspaces/collaboration-merge";
import {
	OUTPUT_THINNING_MAX_LIMIT,
	OUTPUT_THINNING_WINDOW_SECONDS,
} from "../os-workspaces/output-revision-thinning";
import { getOsOutput, type OsOutputScopeParams } from "./os-outputs";
import type { TenantStoreDb } from "./tenant-store";

/** Stored bodies still named by any revision in this workspace. */
export async function referencedOutputBodyKeys(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	keys: readonly string[],
): Promise<Set<string>> {
	if (!keys.length) return new Set();
	if (
		keys.length > OUTPUT_THINNING_MAX_LIMIT ||
		keys.some((key) => !key || key.length > 1_024)
	)
		throw new Error("Invalid output body reference query");
	const rows = await db
		.selectDistinct({ key: osOutputRevisions.bodyR2Key })
		.from(osOutputRevisions)
		.innerJoin(osOutputs, eq(osOutputs.id, osOutputRevisions.outputId))
		.where(
			and(
				eq(osOutputRevisions.organizationId, scope.organizationId),
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				sql`${osOutputRevisions.bodyR2Key} IN (SELECT value FROM json_each(${JSON.stringify(keys)}))`,
			),
		);
	return new Set(rows.flatMap((row) => (row.key ? [row.key] : [])));
}

export interface OutputTransferSnapshot {
	output: OsOutputRow;
	revisions: OsOutputRevisionRow[];
}

export async function snapshotOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams,
): Promise<OutputTransferSnapshot | undefined> {
	const output = await getOsOutput(db, params);
	if (!output) return undefined;
	const revisions = await db
		.select()
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.outputId, params.outputId),
			),
		)
		.orderBy(osOutputRevisions.revision);
	return { output, revisions };
}

/** Import all immutable revision pointers together; bodies remain in R2. */
export async function importOutput(
	db: TenantStoreDb,
	snapshot: OutputTransferSnapshot,
): Promise<OsOutputRow> {
	const { output, revisions } = snapshot;
	if (
		!revisions.length ||
		!revisions.some((row) => row.id === output.currentRevisionId) ||
		revisions.some(
			(row) =>
				row.organizationId !== output.organizationId ||
				row.outputId !== output.id ||
				!row.bodyR2Key,
		)
	)
		throw new Error("Invalid output transfer revisions");
	return db.transaction((tx) => {
		const existing = tx
			.select()
			.from(osOutputs)
			.where(eq(osOutputs.id, output.id))
			.all()[0];
		if (existing) {
			const saved = tx
				.select()
				.from(osOutputRevisions)
				.where(eq(osOutputRevisions.outputId, output.id))
				.orderBy(osOutputRevisions.revision)
				.all();
			if (
				JSON.stringify(existing) !== JSON.stringify(output) ||
				JSON.stringify(saved) !== JSON.stringify(revisions)
			)
				throw new Error("Output transfer conflicts with destination");
			return existing;
		}
		const row = tx.insert(osOutputs).values(output).returning().all()[0]!;
		for (const revision of revisions)
			tx.insert(osOutputRevisions)
				.values({ ...revision, content: "" })
				.run();
		return row;
	});
}

export interface ThinOsOutputRevisionsParams {
	outputId: string;
	revisionIds: string[];
	olderThan: string;
	autosaveNote: string;
	dryRun: boolean;
}

/** The caller checks core references; the owner rechecks its immutable rows and current pointer at deletion. */
export async function thinOsOutputRevisions(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	params: ThinOsOutputRevisionsParams,
): Promise<string[]> {
	if (
		params.revisionIds.length > OUTPUT_THINNING_MAX_LIMIT ||
		!params.autosaveNote ||
		Number.isNaN(Date.parse(params.olderThan))
	)
		throw new Error("Invalid output thinning bounds");
	if (!params.revisionIds.length) return [];
	const r = osOutputRevisions;
	const eligible = and(
		// bound-params: the function rejects more than 40 revision ids.
		inArray(r.id, params.revisionIds),
		eq(r.organizationId, scope.organizationId),
		eq(r.outputId, params.outputId),
		sql`EXISTS (SELECT 1 FROM ${osOutputs} WHERE ${osOutputs.id} = ${r.outputId} AND ${osOutputs.organizationId} = ${scope.organizationId}
 AND ${osOutputs.workspaceId} = ${scope.workspaceId} AND ${osOutputs.currentRevisionId} <> ${r.id})
 AND ${r.createdByKind} = 'user' AND ${r.skillRunId} IS NULL
 AND ${r.versionName} IS NULL
 AND substr(${r.note}, 1, ${params.autosaveNote.length}) = ${params.autosaveNote}
 AND unixepoch(${r.createdAt}) < ${Math.floor(Date.parse(params.olderThan) / 1000)}
 AND ${r.revision} > (SELECT min(first.revision) FROM ${r} AS first WHERE first.output_id = ${r.outputId})
 AND ${r.revision} < (SELECT max(newest.revision) FROM ${r} AS newest WHERE newest.output_id = ${r.outputId})
 AND NOT EXISTS (SELECT 1 FROM ${r} AS reviewed WHERE reviewed.output_id = ${r.outputId}
 AND reviewed.revision > ${r.revision}
 AND (reviewed.note GLOB ('Comparison review: version ' || ${r.revision} || ' against version *' || char(10) || '*')
 OR reviewed.note GLOB ('Comparison review: version * against version ' || ${r.revision} || char(10) || '*')))
 AND EXISTS (SELECT 1 FROM ${r} AS kept WHERE kept.output_id = ${r.outputId}
 AND kept.created_by_kind = ${r.createdByKind} AND kept.created_by_id = ${r.createdById}
 AND kept.revision > ${r.revision} AND unixepoch(kept.created_at) / CAST(${OUTPUT_THINNING_WINDOW_SECONDS} AS INTEGER) = unixepoch(${r.createdAt}) / CAST(${OUTPUT_THINNING_WINDOW_SECONDS} AS INTEGER))`,
	);
	if (params.dryRun)
		return (await db.select({ id: r.id }).from(r).where(eligible)).map(
			(row) => row.id,
		);
	const existing = new Set(
		(
			await db
				.select({ id: r.id })
				.from(r)
				.where(
					and(
						eq(r.organizationId, scope.organizationId),
						eq(r.outputId, params.outputId),
						// bound-params: the function rejects more than 40 revision ids.
						inArray(r.id, params.revisionIds),
					),
				)
		).map((row) => row.id),
	);
	const removed = (
		await db.delete(r).where(eligible).returning({ id: r.id })
	).map((row) => row.id);
	// The owner may have committed a prior delete whose reply or index cleanup was lost.
	return [...removed, ...params.revisionIds.filter((id) => !existing.has(id))];
}

/** Object revision and pointer commit together; the proposal UUID is the replay key. */
export function mergeOsOutputProposal(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	params: CommitCollaborationOutputParams,
):
	| { ok: true; revision: OsOutputRevisionRow }
	| { ok: false; reason: "revision_conflict" } {
	const { proposal, revision } = params;
	if (
		proposal.organizationId !== scope.organizationId ||
		proposal.workspaceId !== scope.workspaceId ||
		proposal.documentType !== "output" ||
		revision.id !== proposal.id ||
		revision.organizationId !== scope.organizationId ||
		revision.outputId !== proposal.documentId ||
		revision.revision !== proposal.baseRevision + 1
	)
		throw new Error("Collaboration output scope mismatch");
	if (
		!revision.bodyR2Key ||
		!revision.contentSha256 ||
		revision.contentBytes === null
	)
		throw new Error("Collaboration output revision body must be stored in R2");
	return db.transaction((tx) => {
		const output = tx
			.select()
			.from(osOutputs)
			.where(
				and(
					eq(osOutputs.id, proposal.documentId),
					eq(osOutputs.organizationId, scope.organizationId),
					eq(osOutputs.workspaceId, scope.workspaceId),
				),
			)
			.get();
		if (!output)
			return { ok: false as const, reason: "revision_conflict" as const };
		const previous = tx
			.select()
			.from(osOutputRevisions)
			.where(eq(osOutputRevisions.id, proposal.id))
			.get();
		if (previous) {
			if (
				previous.organizationId !== scope.organizationId ||
				previous.outputId !== output.id ||
				previous.revision !== revision.revision ||
				previous.contentSha256 !== revision.contentSha256
			)
				return { ok: false as const, reason: "revision_conflict" as const };
			return { ok: true as const, revision: previous };
		}
		const base = tx
			.select()
			.from(osOutputRevisions)
			.where(
				and(
					eq(osOutputRevisions.id, proposal.baseRevisionId),
					eq(osOutputRevisions.organizationId, scope.organizationId),
					eq(osOutputRevisions.outputId, output.id),
					eq(osOutputRevisions.revision, proposal.baseRevision),
				),
			)
			.get();
		if (!base || output.currentRevisionId !== base.id)
			return { ok: false as const, reason: "revision_conflict" as const };
		const [written] = tx
			.insert(osOutputRevisions)
			.values({
				...revision,
				content: "",
				accessEnvelope: mergeOsOutputAccessEnvelopes(
					base.accessEnvelope,
					revision.accessEnvelope,
				),
			})
			.returning()
			.all();
		if (!written)
			throw new Error("Collaboration revision insert returned no row");
		tx.update(osOutputs)
			.set({ currentRevisionId: written.id, updatedAt: written.createdAt })
			.where(eq(osOutputs.id, output.id))
			.run();
		return { ok: true as const, revision: written };
	});
}

/** Runs synchronously inside the object's serialized purge transaction. */
export function purgeWorkspaceDocuments(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
): string[] {
	const documents = db
		.select({ id: osOutputs.id })
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
			),
		);
	db.delete(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.organizationId, scope.organizationId),
				// bound-params: documents is a SQL subquery, not a bound ID list.
				inArray(osOutputRevisions.outputId, documents),
			),
		)
		.run();
	db.delete(osWorkspaceResources)
		.where(
			and(
				eq(osWorkspaceResources.organizationId, scope.organizationId),
				eq(osWorkspaceResources.workspaceId, scope.workspaceId),
			),
		)
		.run();
	return db
		.delete(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
			),
		)
		.returning({ id: osOutputs.id })
		.all()
		.map(({ id }) => id);
}
