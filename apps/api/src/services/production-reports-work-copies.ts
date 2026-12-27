/**
 * One run, approved on Work 1a1807c8: back up, count again, then drop the
 * copies of Work data inside the organization stores. Any difference from the
 * approved counts stops it before the first drop.
 */
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { listSharedMachineToolCalls } from "@tedix/db/queries/machines/tool-calls";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { listOrganizationStoreIds } from "./production-reports-cloudflare";
import { runMachineHistoryPreflight } from "./production-reports-core-store";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

const CALL_PAGE = 200;

type Counts = Record<string, number>;
type Unavailable = { error: "unavailable" };

interface CopyRuntime {
	organizationStoreCopies(
		objectIds: string[],
	): Promise<Array<{ bookmark: string; tables: Counts } | Unavailable>>;
	dropOrganizationStoreCopies(
		objectId: string,
		expected: Counts,
	): Promise<number | Unavailable>;
}

async function readCopies(runtime: CopyRuntime, ids: string[]) {
	const stores = await runtime.organizationStoreCopies(ids);
	return ids.map((objectId, i) => {
		const store = stores[i];
		if (!store || "error" in store)
			throw new Error("An organization store could not be read");
		return { objectId, ...store };
	});
}

function totals(stores: { tables: Counts }[]) {
	const sum: Counts = {};
	for (const { tables } of stores)
		for (const [name, rows] of Object.entries(tables))
			sum[name] = (sum[name] ?? 0) + rows;
	return sum;
}

/** Writes the text under its digest and reads it back. */
async function save(bucket: R2Bucket, text: string) {
	const digest = await sha256Hex(text);
	const key = `private/work-copy-backups/v1/${digest}.json`;
	await bucket.put(key, text);
	const stored = await bucket.get(key);
	if (!stored || (await sha256Hex(await stored.text())) !== digest)
		throw new Error("The backup could not be read back");
	return digest;
}

async function backUpCalls(input: ProductionReportRunInput, bucket: R2Bucket) {
	const pages: string[] = [];
	let count = 0;
	let after = "";
	for (;;) {
		if (Date.now() >= input.deadline) throw new Error("The backup timed out");
		const rows = await listSharedMachineToolCalls(input.context.db, {
			after,
			limit: CALL_PAGE,
		});
		const last = rows.at(-1);
		if (!last) return { count, pages };
		pages.push(await save(bucket, JSON.stringify(rows)));
		count += rows.length;
		after = last.id;
	}
}

export async function deleteWorkCopies(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { env } = input.context;
	const approved = productionWriteGrant("delete_work_copies", env)?.copies;
	if (!approved) throw new Error("Missing approved copy counts");
	const runtime = (env as unknown as { WORKSPACE_RUNTIME: CopyRuntime })
		.WORKSPACE_RUNTIME;
	const bucket = env.TEDI_R2_BUCKET;

	const stores = await readCopies(runtime, await listOrganizationStoreIds(env));
	const calls = await backUpCalls(input, bucket);
	const backup = await save(
		bucket,
		stableStringify({ takenAt: input.now.toISOString(), stores, calls }),
	);

	const [history] = (await runMachineHistoryPreflight(input)).rows;
	const recounted = await readCopies(
		runtime,
		stores.map((store) => store.objectId),
	);
	if (
		calls.count !== approved.sharedCalls ||
		history?.sharedCalls !== approved.sharedCalls ||
		history.sharedOnly !== 0 ||
		stableStringify(totals(stores)) !== stableStringify(approved.tables) ||
		stableStringify(recounted.map((store) => store.tables)) !==
			stableStringify(stores.map((store) => store.tables))
	)
		throw new Error("A count differs from the approved one; nothing deleted");

	let tablesDropped = 0;
	let storesFailed = 0;
	for (const { objectId, tables } of stores) {
		if (!Object.keys(tables).length) continue;
		const dropped = await runtime.dropOrganizationStoreCopies(objectId, tables);
		if (typeof dropped === "number") tablesDropped += dropped;
		else storesFailed++;
	}
	const left = await runtime.organizationStoreCopies(
		stores.map((store) => store.objectId),
	);
	const remaining = left.flatMap((store) => ("error" in store ? [] : [store]));
	const sum = (counts: Counts) =>
		Object.values(counts).reduce((total, rows) => total + rows, 0);
	return {
		rows: [
			{
				backup,
				callsBackedUp: calls.count,
				stores: stores.length,
				rowsBefore: sum(totals(stores)),
				tablesDropped,
				storesFailed,
				rowsLeft: sum(totals(remaining)),
				tablesLeft: Object.keys(totals(remaining)).length,
				storesRecounted: remaining.length,
			},
		],
		complete: storesFailed === 0 && remaining.length === stores.length,
		nextCursor: null,
		store: "postgres",
	};
}
