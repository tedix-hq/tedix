/** Versioned models.dev catalog snapshots: write one, read the latest. */

import { and, desc, eq, inArray, lt } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreTable } from "../core-store/client";
import {
	modelsDevModels as schemaModels,
	modelsDevSnapshots as schemaSnapshots,
	type NewModelsDevModelRow,
} from "../schema/models-dev";
import { chunkForBoundParams } from "../utils/batch";

/** Snapshots kept besides the newest; older ones and their rows are deleted. */
const SNAPSHOTS_KEPT = 4;
/** 15 bound columns per row; D1 allows 100 bound parameters per statement. */
const ROWS_PER_INSERT = 6;

export type ModelsDevModelInput = Omit<NewModelsDevModelRow, "version">;

export async function getLatestModelsDevSnapshot(db: DbQueryClient) {
	const snapshots = coreTable(db, schemaSnapshots);
	const [row] = await db
		.select()
		.from(snapshots)
		.orderBy(desc(snapshots.version))
		.limit(1);
	return row ?? null;
}

/**
 * Store the models as the next snapshot version, unless the newest snapshot
 * already has this digest. The snapshot row goes last in one batch, so readers
 * never see a partly stored version.
 */
export async function storeModelsDevSnapshot(
	db: DbQueryClient,
	params: {
		fetchedAt: string;
		digest: string;
		models: readonly ModelsDevModelInput[];
	},
): Promise<{ version: number; stored: boolean }> {
	const latest = await getLatestModelsDevSnapshot(db);
	if (latest?.sourceDigest === params.digest)
		return { version: latest.version, stored: false };
	const version = (latest?.version ?? 0) + 1;
	const models = coreTable(db, schemaModels);
	const snapshots = coreTable(db, schemaSnapshots);
	const inserts = chunkForBoundParams(
		params.models.map((model) => ({ ...model, version })),
		ROWS_PER_INSERT,
	).map((chunk) => db.insert(models).values(chunk));
	const cutoff = version - SNAPSHOTS_KEPT;
	const statements = [
		...inserts,
		db.insert(snapshots).values({
			version,
			fetchedAt: params.fetchedAt,
			sourceDigest: params.digest,
			modelCount: params.models.length,
		}),
		db.delete(models).where(lt(models.version, cutoff)),
		db.delete(snapshots).where(lt(snapshots.version, cutoff)),
	];
	await db.batch(statements as [(typeof statements)[0], ...typeof statements]);
	return { version, stored: true };
}

export async function listModelsDevModels(
	db: DbQueryClient,
	params: { version: number; providers?: readonly string[] },
) {
	const models = coreTable(db, schemaModels);
	return db
		.select()
		.from(models)
		.where(
			and(
				eq(models.version, params.version),
				// bound-params: callers pass provider ids from a small closed list.
				params.providers?.length
					? inArray(models.provider, [...params.providers])
					: undefined,
			),
		);
}

export async function listModelsDevModelsById(
	db: DbQueryClient,
	params: { version: number; provider: string; modelIds: string[] },
) {
	const models = coreTable(db, schemaModels);
	return db
		.select()
		.from(models)
		.where(
			and(
				eq(models.version, params.version),
				eq(models.provider, params.provider),
				// bound-params: callers pass at most two ids (exact and region-stripped).
				inArray(models.modelId, params.modelIds),
			),
		);
}
