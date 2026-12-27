/**
 * Approved on Work 1a1807c8, in two calls that each fit a short request. The
 * first saves a backup and deletes nothing. The second counts again and drops
 * the copies of Work data inside the organization stores. Any difference from
 * the approved counts stops it before the first drop. A cut-off second call
 * can be repeated: it skips the stores that are already empty.
 */
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	listSharedMachineToolCallIds,
	listSharedMachineToolCalls,
} from "@tedix/db/queries/machines/tool-calls";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import { listOrganizationStoreIds } from "./production-reports-cloudflare";
import { runMachineHistoryPreflight } from "./production-reports-core-store";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

const CALL_PAGE = 200;
const PARALLEL_PAGES = 6;

const CountsSchema = z.record(z.string(), z.int().nonnegative());
type Counts = z.infer<typeof CountsSchema>;
const ManifestSchema = z.object({
	takenAt: z.string(),
	stores: z.array(
		z.object({
			objectId: z.string(),
			bookmark: z.string().min(1),
			tables: CountsSchema,
		}),
	),
	calls: z.object({ count: z.int(), pages: z.array(z.string()) }),
});
type Manifest = z.infer<typeof ManifestSchema>;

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

const rowsIn = (stores: { tables: Counts }[]) =>
	Object.values(totals(stores)).reduce((sum, rows) => sum + rows, 0);

const same = (a: unknown, b: unknown) =>
	stableStringify(a) === stableStringify(b);

const PREFIX = "private/work-copy-backups/v1";

/** Writes the text and reads it back. */
async function save(bucket: R2Bucket, key: string, text: string) {
	await bucket.put(key, text);
	const stored = await bucket.get(key);
	if (!stored || (await stored.text()) !== text)
		throw new Error("The backup could not be read back");
}

function checkTime(input: ProductionReportRunInput) {
	if (Date.now() >= input.deadline)
		throw new Error("The time for this call is used up");
}

async function backUpCalls(input: ProductionReportRunInput, bucket: R2Bucket) {
	const { db } = input.context;
	const ids = await listSharedMachineToolCallIds(db);
	const starts = Array.from(
		{ length: Math.ceil(ids.length / CALL_PAGE) },
		(_, page) => page * CALL_PAGE,
	);
	const pages: string[] = [];
	for (let at = 0; at < starts.length; at += PARALLEL_PAGES) {
		checkTime(input);
		pages.push(
			...(await Promise.all(
				starts.slice(at, at + PARALLEL_PAGES).map(async (start) => {
					const page = ids.slice(start, start + CALL_PAGE);
					const rows = await listSharedMachineToolCalls(db, page);
					if (rows.length !== page.length)
						throw new Error("A shared call disappeared during the backup");
					const text = JSON.stringify(rows);
					const digest = await sha256Hex(text);
					await save(bucket, `${PREFIX}/${digest}.json`, text);
					return digest;
				}),
			)),
		);
	}
	return { count: ids.length, pages };
}

async function backUp(
	input: ProductionReportRunInput,
	runtime: CopyRuntime,
	key: string,
): Promise<Manifest> {
	const { env } = input.context;
	const [stores, calls] = await Promise.all([
		listOrganizationStoreIds(env).then((ids) => readCopies(runtime, ids)),
		backUpCalls(input, env.TEDI_R2_BUCKET),
	]);
	const manifest = { takenAt: input.now.toISOString(), stores, calls };
	await save(env.TEDI_R2_BUCKET, key, stableStringify(manifest));
	return manifest;
}

export async function deleteWorkCopies(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { env } = input.context;
	const grant = productionWriteGrant("delete_work_copies", env);
	const approved = grant?.copies;
	if (!approved) throw new Error("Missing approved copy counts");
	const runtime = (env as unknown as { WORKSPACE_RUNTIME: CopyRuntime })
		.WORKSPACE_RUNTIME;
	const key = `${PREFIX}/manifest-${grant.approvalRequestId}.json`;
	const saved = await env.TEDI_R2_BUCKET.get(key);
	const manifest = saved
		? ManifestSchema.parse(JSON.parse(await saved.text()))
		: await backUp(input, runtime, key);
	const { stores, calls } = manifest;
	const summary = {
		backup: await sha256Hex(stableStringify(manifest)),
		backupTakenAt: manifest.takenAt,
		callsBackedUp: calls.count,
		stores: stores.length,
		rowsBackedUp: rowsIn(stores),
	};
	if (
		calls.count !== approved.sharedCalls ||
		!same(totals(stores), approved.tables)
	)
		throw new Error("The backup differs from the approved counts");
	if (!saved)
		return {
			rows: [{ step: "backup", ...summary }],
			complete: true,
			nextCursor: null,
			store: "postgres",
		};

	const [ids, history] = await Promise.all([
		listOrganizationStoreIds(env),
		runMachineHistoryPreflight(input),
	]);
	const now = await readCopies(runtime, ids);
	const [shared] = history.rows;
	const unchanged = now.every(({ objectId, tables }) => {
		const before = stores.find((store) => store.objectId === objectId);
		return !Object.keys(tables).length || same(tables, before?.tables);
	});
	if (
		!unchanged ||
		stores.some((store) => !ids.includes(store.objectId)) ||
		shared?.sharedCalls !== approved.sharedCalls ||
		shared.sharedOnly !== 0
	)
		throw new Error("A count differs from the approved one; nothing deleted");
	checkTime(input);

	const dropped = await Promise.all(
		now
			.filter(({ tables }) => Object.keys(tables).length)
			.map(({ objectId, tables }) =>
				runtime.dropOrganizationStoreCopies(objectId, tables),
			),
	);
	const left = await readCopies(runtime, ids);
	return {
		rows: [
			{
				step: "delete",
				...summary,
				rowsBefore: rowsIn(now),
				tablesDropped: dropped.reduce<number>(
					(sum, count) => sum + (typeof count === "number" ? count : 0),
					0,
				),
				storesFailed: dropped.filter((count) => typeof count !== "number")
					.length,
				rowsLeft: rowsIn(left),
				tablesLeft: Object.keys(totals(left)).length,
			},
		],
		complete: Object.keys(totals(left)).length === 0,
		nextCursor: null,
		store: "postgres",
	};
}
