import type {
	HarnessSubjectTraceBundle,
	TraceBundle,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import { and, desc, eq, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import type {
	HarnessSubjectTraceBundleRow,
	TraceBundleRow,
} from "../../schema/harness-trace-bundles";
import { safeJsonObject } from "./persistence-json";
import type { HarnessSubjectRef } from "./subjects";
import {
	mergeTraceBundleMetadata,
	traceBundleMetadata,
	unionTraceBundleIds,
} from "./trace-bundle-metadata";
import {
	harnessSubjectTraceBundles,
	harnessVersions,
	traceBundles,
} from "../../schema-pg/tables/evaluations";
import { tedis } from "../../schema-pg/tables/tedis";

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
	const conditions = [
		eq(traceBundles.tediId, options.tediId),
		eq(traceBundles.orgId, options.organizationId),
	];
	if (options.bundleId !== undefined) {
		conditions.push(eq(traceBundles.id, options.bundleId));
	}
	if (options.runId) {
		conditions.push(eq(traceBundles.runId, options.runId));
	}
	if (options.harnessVersionId) {
		conditions.push(
			eq(traceBundles.harnessVersionId, options.harnessVersionId),
		);
	}
	if (options.bodyPlane === "shared") {
		return db
			.select()
			.from(traceBundles)
			.where(and(...conditions))
			.orderBy(desc(traceBundles.createdAt))
			.limit(options.limit ?? 50);
	}
	const rows = await db
		.select({
			...getColumns(traceBundles),
			summary: sql<
				string | null
			>`case when ${traceBundles.archiveBodySha256} is null then ${traceBundles.summary} end`.as(
				"summary",
			),
			metadata:
				sql`case when ${traceBundles.archiveBodySha256} is null then ${traceBundles.metadata} end`
					.mapWith(traceBundles.metadata)
					.as("metadata"),
		})
		.from(traceBundles)
		.where(and(...conditions))
		.orderBy(desc(traceBundles.createdAt))
		.limit(options.limit ?? 50);
	return rows;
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
	const columns =
		options.bodyPlane === "r2"
			? {
					...getColumns(harnessSubjectTraceBundles),
					summary: sql<
						string | null
					>`case when ${harnessSubjectTraceBundles.archiveBodySha256} is null then ${harnessSubjectTraceBundles.summary} end`.as(
						"summary",
					),
					metadata:
						sql`case when ${harnessSubjectTraceBundles.archiveBodySha256} is null then ${harnessSubjectTraceBundles.metadata} end`
							.mapWith(harnessSubjectTraceBundles.metadata)
							.as("metadata"),
				}
			: getColumns(harnessSubjectTraceBundles);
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

export async function recordTraceBundle(
	db: DbQueryClient,
	bundle: TraceBundle,
): Promise<boolean> {
	const version = (
		await db
			.select({ tediId: harnessVersions.tediId, orgId: harnessVersions.orgId })
			.from(harnessVersions)
			.where(eq(harnessVersions.id, bundle.harnessVersionId))
			.limit(1)
	)[0];
	const tedi = (
		await db
			.select({ organizationId: tedis.organizationId })
			.from(tedis)
			.where(eq(tedis.id, bundle.tediId))
			.limit(1)
	)[0];
	if (
		!version ||
		!tedi ||
		tedi.organizationId !== bundle.orgId ||
		version.tediId !== bundle.tediId ||
		version.orgId !== bundle.orgId
	) {
		return false;
	}
	const existingRows = await db
		.select()
		.from(traceBundles)
		.where(eq(traceBundles.id, bundle.id))
		.limit(1);
	const existing = existingRows[0];
	// The ledger mirror and learning trace emit the same run's bundle. Allow
	// both writes for the same tedi, org, and run and keep the first version.
	if (
		existing &&
		(existing.tediId !== bundle.tediId ||
			existing.orgId !== bundle.orgId ||
			existing.runId !== bundle.runId)
	) {
		return false;
	}

	if (!existing) {
		await db
			.insert(traceBundles)
			.values({
				id: bundle.id,
				tediId: bundle.tediId,
				orgId: bundle.orgId,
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
			.onConflictDoNothing({ target: traceBundles.id });
		const persisted = (
			await db
				.select({
					tediId: traceBundles.tediId,
					orgId: traceBundles.orgId,
					runId: traceBundles.runId,
				})
				.from(traceBundles)
				.where(eq(traceBundles.id, bundle.id))
				.limit(1)
		)[0];
		return (
			persisted?.tediId === bundle.tediId &&
			persisted.orgId === bundle.orgId &&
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
		.update(traceBundles)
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
				eq(traceBundles.id, bundle.id),
				eq(traceBundles.tediId, bundle.tediId),
				eq(traceBundles.orgId, bundle.orgId),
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
