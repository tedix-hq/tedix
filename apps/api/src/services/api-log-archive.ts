import type { DbClient } from "@tedix/db/client";
import { postgresClientView } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import {
	configureLogArchives,
	configureLogStore,
	getLogStores,
} from "@tedix/db/log-stores";
import type {
	LogArchiveReadRequest,
	LogArchiveSource,
} from "@tedix/db/utils/log-archive";

/**
 * Attach the R2 log archive to a request's client. Every request does this and
 * few read an archive, so the reader and the logs schema load with the first
 * read. Both used to be part of each new isolate's first grant check.
 */
export function configureApiLogArchive(db: DbClient, env: CloudflareEnv): void {
	const stores = getLogStores(db);
	const bucket = env.TEDI_R2_BUCKET;
	if (!bucket || stores?.archives?.length) return;
	const attachedPartitions = async () => {
		const { readLogPartition } =
			await import("@tedix/db/queries/log-partitions");
		const rows = await Promise.all(
			(getLogStores(db)?.partitions ?? []).map((partition) =>
				readLogPartition(partition.db),
			),
		);
		return rows.flatMap((row) => (row ? [row.id] : []));
	};
	// One reader per client: it keeps the manifests a request already parsed.
	let reader: Promise<LogArchiveSource> | undefined;
	const load = () =>
		(reader ??= import("./r2-log-archive").then(
			({ createR2ParquetLogArchiveSource }) =>
				createR2ParquetLogArchiveSource(bucket, attachedPartitions),
		));
	const archives: LogArchiveSource[] = [
		{
			listPartitions: async (scope, range) =>
				(await load()).listPartitions(scope, range),
			readPage: async <T>(request: LogArchiveReadRequest) =>
				(await load()).readPage<T>(request),
			receipt: async (partition) => (await load()).receipt(partition),
		},
	];
	if (stores) configureLogArchives(db, archives);
	else configureLogStore(db, env, archives, postgresClientView(db));
}

/**
 * Wrap the body of a cron, queue, workflow or kernel core store scope, so work
 * outside a request reads the same archived history as a request does.
 */
export function withLogArchive<A extends unknown[], T>(
	env: CloudflareEnv,
	fn: (...args: A) => T,
): (...args: A) => T {
	return (...args) => {
		configureApiLogArchive(coreDb(env), env);
		return fn(...args);
	};
}
