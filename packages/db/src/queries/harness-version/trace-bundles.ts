import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import type {
	HarnessSubjectTraceBundle,
	TraceBundle,
	TraceBundleWorkstation,
} from "@tedix/api-contract/schemas/harness-version";
import { TraceBundleWorkstationSchema } from "@tedix/api-contract/schemas/harness-version";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	gt,
	isNotNull,
	isNull,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type HarnessSubjectTraceBundleRow,
	harnessSubjectTraceBundles,
	harnessVersions,
	type TraceBundleRow,
	traceBundles,
} from "../../schema/harness-versions";
import { tedis } from "../../schema/tedis";
import {
	type JsonObject,
	optionalJsonObject,
	safeJsonObject,
} from "./persistence-json";
import type { HarnessSubjectRef } from "./subjects";

/**
 * Where an organization's trace bundle bodies are read from. `shared` serves
 * the core columns even when an R2 copy is indexed; `r2` serves the indexed
 * copy. The core columns are kept in both cases until the copy is retired.
 */
export type TraceBundleBodyPlane = "shared" | "r2";

export interface ListTraceBundlesOptions {
	tediId: string;
	organizationId: string;
	bodyPlane: TraceBundleBodyPlane;
	bundleId?: string;
	runId?: string;
	harnessVersionId?: string;
	limit?: number;
}

export async function listTraceBundles(
	db: DbQueryClient,
	options: ListTraceBundlesOptions,
): Promise<TraceBundleRow[]> {
	const table = coreTable(db, traceBundles);
	const conditions = [
		eq(table.tediId, options.tediId),
		or(eq(table.orgId, options.organizationId), isNull(table.orgId)),
	];
	if (options.bundleId !== undefined) {
		conditions.push(eq(table.id, options.bundleId));
	}
	if (options.runId) {
		conditions.push(eq(table.runId, options.runId));
	}
	if (options.harnessVersionId) {
		conditions.push(eq(table.harnessVersionId, options.harnessVersionId));
	}
	if (options.bodyPlane === "shared") {
		return db
			.select()
			.from(table)
			.where(and(...conditions))
			.orderBy(desc(table.createdAt))
			.limit(options.limit ?? 50);
	}
	const rows = await db
		.select({
			...getColumns(table),
			summary: sql<
				string | null
			>`case when ${table.archiveBodySha256} is null then ${table.summary} end`.as(
				"summary",
			),
			metadata:
				sql`case when ${table.archiveBodySha256} is null then ${table.metadata} end`
					.mapWith(table.metadata)
					.as("metadata"),
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(desc(table.createdAt))
		.limit(options.limit ?? 50);
	return rows;
}

type TraceBundleArchiveScope = {
	organizationId: string;
	tediId: string;
	bundleId: string;
};

function traceBundleArchiveScope(
	table: typeof traceBundles,
	scope: TraceBundleArchiveScope,
) {
	return and(
		eq(table.id, scope.bundleId),
		eq(table.tediId, scope.tediId),
		eq(table.orgId, scope.organizationId),
	);
}

// Use the database's own text representation for the compare-and-set. SQLite
// stores JSON as text, while core Postgres stores it as jsonb.
function archiveMetadataText(table: typeof traceBundles) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getTraceBundleForArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
) {
	const table = coreTable(db, traceBundles);
	return (
		await db
			.select({
				summary: table.summary,
				metadata: archiveMetadataText(table).as("archive_metadata_text"),
				outcome: table.outcome,
			})
			.from(table)
			.where(traceBundleArchiveScope(table, scope))
			.limit(1)
	)[0];
}

export async function publishTraceBundleArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
	snapshot: NonNullable<Awaited<ReturnType<typeof getTraceBundleForArchive>>>,
	pointer: Pick<TraceBundleRow, "archiveBodySha256" | "archiveBodyBytes">,
) {
	const table = coreTable(db, traceBundles);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				traceBundleArchiveScope(table, scope),
				sql`${table.summary} is not distinct from ${snapshot.summary}`,
				sql`${archiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
				sql`${table.outcome} is not distinct from ${snapshot.outcome}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

export type TraceBundleBodyPageFilter =
	| "terminal_unindexed"
	| "indexed"
	| "all";

export interface ListOrganizationTraceBundleBodiesParams {
	organizationId: string;
	filter: TraceBundleBodyPageFilter;
	afterId?: string;
	limit: number;
}

/** One organization's bundle bodies in id order, for an operator's paced move. */
export async function listOrganizationTraceBundleBodies(
	db: DbQueryClient,
	params: ListOrganizationTraceBundleBodiesParams,
) {
	const table = coreTable(db, traceBundles);
	const conditions: SQL[] = [eq(table.orgId, params.organizationId)];
	if (params.afterId !== undefined)
		conditions.push(gt(table.id, params.afterId));
	if (params.filter === "terminal_unindexed") {
		conditions.push(
			isNull(table.archiveBodySha256),
			isNotNull(table.outcome),
			ne(table.outcome, "unknown"),
		);
	} else if (params.filter === "indexed") {
		conditions.push(isNotNull(table.archiveBodySha256));
	}
	return db
		.select({
			id: table.id,
			tediId: table.tediId,
			summary: table.summary,
			metadata: archiveMetadataText(table).as("archive_metadata_text"),
			outcome: table.outcome,
			archiveBodySha256: table.archiveBodySha256,
			archiveBodyBytes: table.archiveBodyBytes,
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(asc(table.id))
		.limit(params.limit);
}

/** Drop the R2 index of one bundle so reads use the core columns again. */
export async function clearTraceBundleArchive(
	db: DbQueryClient,
	scope: TraceBundleArchiveScope,
	archiveBodySha256: string,
) {
	const table = coreTable(db, traceBundles);
	const matches = await db
		.update(table)
		.set({ archiveBodySha256: null, archiveBodyBytes: null })
		.where(
			and(
				traceBundleArchiveScope(table, scope),
				eq(table.archiveBodySha256, archiveBodySha256),
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

export type HarnessSubjectTraceBundleArchiveScope = {
	organizationId: string;
	bundleId: string;
};

function harnessSubjectTraceBundleArchiveScope(
	table: typeof harnessSubjectTraceBundles,
	scope: HarnessSubjectTraceBundleArchiveScope,
) {
	return and(
		eq(table.id, scope.bundleId),
		eq(table.orgId, scope.organizationId),
	);
}

function subjectArchiveMetadataText(table: typeof harnessSubjectTraceBundles) {
	return sql<string | null>`cast(${table.metadata} as text)`;
}

export async function getHarnessSubjectTraceBundleForArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	return (
		await db
			.select({
				subjectKind: table.subjectKind,
				subjectId: table.subjectId,
				conversationId: table.conversationId,
				summary: table.summary,
				metadata: subjectArchiveMetadataText(table).as("archive_metadata_text"),
				outcome: table.outcome,
			})
			.from(table)
			.where(harnessSubjectTraceBundleArchiveScope(table, scope))
			.limit(1)
	)[0];
}

/** Index a verified R2 copy, only if the body is still the one copied. */
export async function publishHarnessSubjectTraceBundleArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
	snapshot: NonNullable<
		Awaited<ReturnType<typeof getHarnessSubjectTraceBundleForArchive>>
	>,
	pointer: Pick<
		HarnessSubjectTraceBundleRow,
		"archiveBodySha256" | "archiveBodyBytes"
	>,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const matches = await db
		.update(table)
		.set(pointer)
		.where(
			and(
				harnessSubjectTraceBundleArchiveScope(table, scope),
				sql`${table.summary} is not distinct from ${snapshot.summary}`,
				sql`${subjectArchiveMetadataText(table)} is not distinct from ${snapshot.metadata}`,
				sql`${table.outcome} is not distinct from ${snapshot.outcome}`,
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

/** One organization's subject bundle bodies in id order, for an operator's paced move. */
export async function listOrganizationHarnessSubjectTraceBundleBodies(
	db: DbQueryClient,
	params: ListOrganizationTraceBundleBodiesParams,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const conditions: SQL[] = [eq(table.orgId, params.organizationId)];
	if (params.afterId !== undefined)
		conditions.push(gt(table.id, params.afterId));
	if (params.filter === "terminal_unindexed") {
		conditions.push(
			isNull(table.archiveBodySha256),
			isNotNull(table.outcome),
			ne(table.outcome, "unknown"),
		);
	} else if (params.filter === "indexed") {
		conditions.push(isNotNull(table.archiveBodySha256));
	}
	return db
		.select({
			id: table.id,
			subjectKind: table.subjectKind,
			subjectId: table.subjectId,
			conversationId: table.conversationId,
			summary: table.summary,
			metadata: subjectArchiveMetadataText(table).as("archive_metadata_text"),
			outcome: table.outcome,
			archiveBodySha256: table.archiveBodySha256,
			archiveBodyBytes: table.archiveBodyBytes,
		})
		.from(table)
		.where(and(...conditions))
		.orderBy(asc(table.id))
		.limit(params.limit);
}

/** Drop the R2 index of one subject bundle so reads use the core columns again. */
export async function clearHarnessSubjectTraceBundleArchive(
	db: DbQueryClient,
	scope: HarnessSubjectTraceBundleArchiveScope,
	archiveBodySha256: string,
) {
	const table = coreTable(db, harnessSubjectTraceBundles);
	const matches = await db
		.update(table)
		.set({ archiveBodySha256: null, archiveBodyBytes: null })
		.where(
			and(
				harnessSubjectTraceBundleArchiveScope(table, scope),
				eq(table.archiveBodySha256, archiveBodySha256),
			),
		)
		.returning({ id: table.id });
	return matches.length === 1;
}

export interface ListHarnessSubjectTraceBundlesOptions extends HarnessSubjectRef {
	runId?: string;
	harnessVersionId?: string;
	limit?: number;
	/** `r2` omits the core body of indexed rows; the caller reads the R2 copy. */
	bodyPlane?: TraceBundleBodyPlane;
}

export async function listHarnessSubjectTraceBundles(
	db: DbClient,
	options: ListHarnessSubjectTraceBundlesOptions,
): Promise<HarnessSubjectTraceBundleRow[]> {
	const conditions = [
		eq(harnessSubjectTraceBundles.subjectKind, options.subjectKind),
		eq(harnessSubjectTraceBundles.subjectId, options.subjectId),
	];
	if (options.runId) {
		conditions.push(eq(harnessSubjectTraceBundles.runId, options.runId));
	}
	if (options.harnessVersionId) {
		conditions.push(
			eq(harnessSubjectTraceBundles.harnessVersionId, options.harnessVersionId),
		);
	}
	const table = harnessSubjectTraceBundles;
	const columns =
		options.bodyPlane === "r2"
			? {
					...getColumns(table),
					summary: sql<
						string | null
					>`case when ${table.archiveBodySha256} is null then ${table.summary} end`.as(
						"summary",
					),
					metadata:
						sql`case when ${table.archiveBodySha256} is null then ${table.metadata} end`
							.mapWith(table.metadata)
							.as("metadata"),
				}
			: getColumns(table);
	const rows = await db
		.select(columns)
		.from(harnessSubjectTraceBundles)
		.where(and(...conditions))
		.orderBy(desc(harnessSubjectTraceBundles.createdAt))
		.limit(options.limit ?? 50);
	return rows;
}

/** Clear a subject bundle's raw-evidence pointer after an audited retention deletion. */
export async function clearHarnessSubjectTraceBundleUri(
	db: DbClient,
	id: string,
	metadata: Record<string, unknown>,
): Promise<void> {
	await db
		.update(harnessSubjectTraceBundles)
		.set({
			bundleUri: null,
			metadata: safeJsonObject(metadata),
			archiveBodySha256: null,
			archiveBodyBytes: null,
		})
		.where(eq(harnessSubjectTraceBundles.id, id));
}

/**
 * Insert a trace bundle. Conflict-do-nothing on `id` so the per-run idempotent
 * emission (`${runId}:bundle`) survives queue retries.
 */
/**
 * Union two id lists, order-preserving + de-duped + null-safe. The trace bundle
 * is emitted from TWO independent queued steps (ledger-mirror has the event ids;
 * the brain-bridge re-emit has the rationale/artifact ids), so whichever lands
 * second must MERGE its ids into the existing row rather than no-op.
 */
export function unionTraceBundleIds(
	existing: readonly string[] | null | undefined,
	incoming: readonly string[] | null | undefined,
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of [...(existing ?? []), ...(incoming ?? [])]) {
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}

function unionMetadataStringArray(
	existing: unknown,
	incoming: unknown,
): string[] | undefined {
	if (!Array.isArray(existing) && !Array.isArray(incoming)) return undefined;
	const merged = unionTraceBundleIds(
		Array.isArray(existing)
			? existing.filter((id) => typeof id === "string")
			: [],
		Array.isArray(incoming)
			? incoming.filter((id) => typeof id === "string")
			: [],
	);
	return merged;
}

function mergeTraceBundleWorkstation(
	existing: JsonValue | undefined,
	incoming: JsonValue | undefined,
): TraceBundleWorkstation | undefined {
	const existingWorkstation = TraceBundleWorkstationSchema.safeParse(existing);
	const incomingWorkstation = TraceBundleWorkstationSchema.safeParse(incoming);
	const existingData = existingWorkstation.success
		? existingWorkstation.data
		: null;
	const incomingData = incomingWorkstation.success
		? incomingWorkstation.data
		: null;
	if (!existingData && !incomingData) return undefined;
	const preferred = incomingData ?? existingData;
	if (!preferred) return undefined;
	return {
		profileId: preferred.profileId,
		workstationId: preferred.workstationId,
		leaseId: incomingData?.leaseId ?? existingData?.leaseId ?? null,
		sessionIds: unionTraceBundleIds(
			existingData?.sessionIds,
			incomingData?.sessionIds,
		),
		participantIds: unionTraceBundleIds(
			existingData?.participantIds,
			incomingData?.participantIds,
		),
	};
}

function traceBundleMetadata(
	metadata: Record<string, unknown> | null | undefined,
	workstation: TraceBundleWorkstation | null | undefined,
): JsonObject | null {
	const next = mergeTraceBundleMetadata(
		metadata,
		workstation ? { workstation } : null,
	);
	return next && Object.keys(next).length > 0 ? next : null;
}

/**
 * Merge trace metadata from the two independent isolate emitters. Incoming keys
 * can fill/refresh the envelope, but id arrays inside `bodyExecutionResult`
 * merge like top-level trace ids so a later ids-only emission cannot erase
 * artifact/rationale evidence from the bridge path.
 */
export function mergeTraceBundleMetadata(
	existing: Record<string, unknown> | null | undefined,
	incoming: Record<string, unknown> | null | undefined,
): JsonObject | null {
	const existingObject = optionalJsonObject(
		existing,
		"existing trace bundle metadata",
	);
	const incomingObject = optionalJsonObject(
		incoming,
		"incoming trace bundle metadata",
	);
	if (!existingObject && !incomingObject) return null;

	const merged: JsonObject = {
		...existingObject,
		...incomingObject,
	};
	const existingResult = safeJsonObject(existingObject?.bodyExecutionResult);
	const incomingResult = safeJsonObject(incomingObject?.bodyExecutionResult);

	if (existingResult || incomingResult) {
		const bodyExecutionResult: JsonObject = {
			...existingResult,
			...incomingResult,
		};
		for (const key of ["approvalIds", "artifactIds", "runtimeServices"]) {
			const unioned = unionMetadataStringArray(
				existingResult?.[key],
				incomingResult?.[key],
			);
			if (unioned) bodyExecutionResult[key] = unioned;
		}
		merged.bodyExecutionResult = bodyExecutionResult;
	}

	const workstation = mergeTraceBundleWorkstation(
		existingObject?.workstation,
		incomingObject?.workstation,
	);
	if (workstation) {
		merged.workstation = JsonValueSchema.parse(workstation);
	}

	return Object.keys(merged).length > 0 ? merged : null;
}

export async function recordTraceBundle(
	db: DbQueryClient,
	bundle: TraceBundle,
): Promise<boolean> {
	const table = coreTable(db, traceBundles);
	const versions = coreTable(db, harnessVersions);
	const owners = coreTable(db, tedis);
	const version = (
		await db
			.select({ tediId: versions.tediId, orgId: versions.orgId })
			.from(versions)
			.where(eq(versions.id, bundle.harnessVersionId))
			.limit(1)
	)[0];
	const tedi = (
		await db
			.select({ organizationId: owners.organizationId })
			.from(owners)
			.where(eq(owners.id, bundle.tediId))
			.limit(1)
	)[0];
	if (
		!version ||
		!tedi ||
		tedi.organizationId !== (bundle.orgId ?? null) ||
		version.tediId !== bundle.tediId ||
		(version.orgId !== null && version.orgId !== (bundle.orgId ?? null))
	) {
		return false;
	}
	const existingRows = await db
		.select()
		.from(table)
		.where(eq(table.id, bundle.id))
		.limit(1);
	const existing = existingRows[0];
	// The ledger mirror and learning trace emit the same run's bundle. Allow
	// both writes for the same tedi, org, and run and keep the first version.
	if (
		existing &&
		(existing.tediId !== bundle.tediId ||
			existing.orgId !== (bundle.orgId ?? null) ||
			existing.runId !== bundle.runId)
	) {
		return false;
	}

	if (!existing) {
		await db
			.insert(table)
			.values({
				id: bundle.id,
				tediId: bundle.tediId,
				orgId: bundle.orgId ?? null,
				conversationId: bundle.conversationId ?? null,
				runId: bundle.runId,
				harnessVersionId: bundle.harnessVersionId,
				eventIds: bundle.eventIds ?? [],
				rationaleRecordIds: bundle.rationaleRecordIds ?? [],
				artifactIds: bundle.artifactIds ?? [],
				evalResultId: bundle.evalResultId ?? null,
				bundleUri: bundle.bundleUri ?? null,
				summary: bundle.summary ?? null,
				outcome: bundle.outcome ?? null,
				metadata: traceBundleMetadata(bundle.metadata, bundle.workstation),
				createdAt: bundle.createdAt,
			})
			// Guard the read→write race: if a concurrent emission inserted the row
			// between our SELECT and INSERT, do nothing — its arrays land first and
			// our ids arrive on the next (retried) emission's merge path.
			.onConflictDoNothing({ target: table.id });
		const persisted = (
			await db
				.select({
					tediId: table.tediId,
					orgId: table.orgId,
					runId: table.runId,
				})
				.from(table)
				.where(eq(table.id, bundle.id))
				.limit(1)
		)[0];
		return (
			persisted?.tediId === bundle.tediId &&
			persisted.orgId === (bundle.orgId ?? null) &&
			persisted.runId === bundle.runId
		);
	}

	const summary = existing.summary ?? bundle.summary ?? null;
	const metadata = mergeTraceBundleMetadata(
		existing.metadata,
		traceBundleMetadata(bundle.metadata, bundle.workstation),
	);
	const summaryChanged = summary !== existing.summary;
	const metadataChanged =
		JSON.stringify(metadata) !== JSON.stringify(existing.metadata);
	await db
		.update(table)
		.set({
			eventIds: unionTraceBundleIds(existing.eventIds, bundle.eventIds),
			rationaleRecordIds: unionTraceBundleIds(
				existing.rationaleRecordIds,
				bundle.rationaleRecordIds,
			),
			artifactIds: unionTraceBundleIds(
				existing.artifactIds,
				bundle.artifactIds,
			),
			evalResultId: existing.evalResultId ?? bundle.evalResultId ?? null,
			bundleUri: existing.bundleUri ?? bundle.bundleUri ?? null,
			outcome: existing.outcome ?? bundle.outcome ?? null,
			...(summaryChanged && { summary }),
			...(metadataChanged && { metadata }),
			// A later emission may add body data after the terminal outcome.
			...((summaryChanged || metadataChanged) && {
				archiveBodySha256: null,
				archiveBodyBytes: null,
			}),
		})
		.where(
			and(
				eq(table.id, bundle.id),
				eq(table.tediId, bundle.tediId),
				bundle.orgId ? eq(table.orgId, bundle.orgId) : isNull(table.orgId),
			),
		);
	return true;
}

export async function recordHarnessSubjectTraceBundle(
	db: DbClient,
	bundle: HarnessSubjectTraceBundle,
): Promise<void> {
	const existingRows = await db
		.select()
		.from(harnessSubjectTraceBundles)
		.where(eq(harnessSubjectTraceBundles.id, bundle.id))
		.limit(1);
	const existing = existingRows[0];

	if (!existing) {
		await db
			.insert(harnessSubjectTraceBundles)
			.values({
				id: bundle.id,
				subjectKind: bundle.subjectKind,
				subjectId: bundle.subjectId,
				tediId: bundle.tediId ?? null,
				orgId: bundle.orgId ?? null,
				conversationId: bundle.conversationId ?? null,
				runId: bundle.runId,
				harnessVersionId: bundle.harnessVersionId,
				eventIds: bundle.eventIds ?? [],
				rationaleRecordIds: bundle.rationaleRecordIds ?? [],
				artifactIds: bundle.artifactIds ?? [],
				evalResultId: bundle.evalResultId ?? null,
				bundleUri: bundle.bundleUri ?? null,
				summary: bundle.summary ?? null,
				outcome: bundle.outcome ?? null,
				metadata: traceBundleMetadata(bundle.metadata, bundle.workstation),
				createdAt: bundle.createdAt,
			})
			.onConflictDoNothing({ target: harnessSubjectTraceBundles.id });
		return;
	}

	const summary = existing.summary ?? bundle.summary ?? null;
	const metadata = mergeTraceBundleMetadata(
		existing.metadata,
		traceBundleMetadata(bundle.metadata, bundle.workstation),
	);
	const bodyChanged =
		summary !== existing.summary ||
		JSON.stringify(metadata) !== JSON.stringify(existing.metadata);
	await db
		.update(harnessSubjectTraceBundles)
		.set({
			eventIds: unionTraceBundleIds(existing.eventIds, bundle.eventIds),
			rationaleRecordIds: unionTraceBundleIds(
				existing.rationaleRecordIds,
				bundle.rationaleRecordIds,
			),
			artifactIds: unionTraceBundleIds(
				existing.artifactIds,
				bundle.artifactIds,
			),
			harnessVersionId: existing.harnessVersionId || bundle.harnessVersionId,
			evalResultId: existing.evalResultId ?? bundle.evalResultId ?? null,
			bundleUri: existing.bundleUri ?? bundle.bundleUri ?? null,
			summary,
			outcome: existing.outcome ?? bundle.outcome ?? null,
			metadata,
			// An R2 copy of the previous body no longer matches.
			...(bodyChanged && { archiveBodySha256: null, archiveBodyBytes: null }),
		})
		.where(eq(harnessSubjectTraceBundles.id, bundle.id));
}
