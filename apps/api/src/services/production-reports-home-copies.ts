/**
 * Approved on Work 1a1807c8, in two calls that each fit a short request. The
 * first saves the rows and recovery points and deletes nothing. The second
 * reads every personal store again and drops the copied tables. It stops when
 * a store cannot be read, a row differs from the backup, or the totals are not
 * the approved ones. A cut-off second call can be repeated.
 */
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import * as z from "zod";
import { listWorkspaceStoreIds } from "./production-reports-cloudflare";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

const APPROVED = { stores: 3, rows: 206 };
const STORE_PAGE = 100;
const PARALLEL_PAGES = 3;

const CopiesSchema = z.object({
	bookmark: z.string().min(1),
	rows: z.array(
		z.object({
			kind: z.string(),
			page_key: z.string(),
			position: z.int(),
			payload: z.string(),
		}),
	),
});
type Copies = z.infer<typeof CopiesSchema>;
const BackupSchema = z.object({
	takenAt: z.string(),
	stores: z.array(CopiesSchema.extend({ objectId: z.string() })),
});
type Backup = z.infer<typeof BackupSchema>;

type Unavailable = { error: "unavailable" };

interface HomeCopyRuntime {
	homePageCopies(
		objectIds: string[],
	): Promise<Array<Copies | null | Unavailable>>;
	dropHomePageCopies(
		objectId: string,
		saved: Copies["rows"],
	): Promise<number | Unavailable>;
}

/** The stores among these that have the copied table. */
async function readCopies(runtime: HomeCopyRuntime, ids: string[]) {
	const found: Backup["stores"] = [];
	for (let at = 0; at < ids.length; at += STORE_PAGE * PARALLEL_PAGES) {
		const pages = Array.from({ length: PARALLEL_PAGES }, (_, page) =>
			ids.slice(at + page * STORE_PAGE, at + (page + 1) * STORE_PAGE),
		).filter((page) => page.length);
		await Promise.all(
			pages.map(async (page) => {
				const stores = await runtime.homePageCopies(page);
				for (const [i, objectId] of page.entries()) {
					const store = stores[i];
					if (store === undefined || (store && "error" in store))
						throw new Error("A personal store could not be read");
					if (store) found.push({ objectId, ...store });
				}
			}),
		);
	}
	return found.sort((a, b) => a.objectId.localeCompare(b.objectId));
}

const rowsIn = (stores: { rows: unknown[] }[]) =>
	stores.reduce((sum, { rows }) => sum + rows.length, 0);

export async function deleteHomePageCopies(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { env } = input.context;
	const grant = productionWriteGrant("delete_home_page_copies", env);
	if (!grant) throw new Error("Missing write grant");
	const runtime = (env as unknown as { WORKSPACE_RUNTIME: HomeCopyRuntime })
		.WORKSPACE_RUNTIME;
	const bucket = env.TEDI_R2_BUCKET;
	const key = `private/home-page-copy-backups/v1/${grant.approvalRequestId}.json`;
	const [ids, saved] = await Promise.all([
		listWorkspaceStoreIds(env),
		bucket.get(key).then((object) => object?.text()),
	]);
	const now = await readCopies(runtime, ids);
	const backup: Backup = saved
		? BackupSchema.parse(JSON.parse(saved))
		: { takenAt: input.now.toISOString(), stores: now };
	if (
		backup.stores.length !== APPROVED.stores ||
		rowsIn(backup.stores) !== APPROVED.rows
	)
		throw new Error(
			`Found ${rowsIn(backup.stores)} rows in ${backup.stores.length} stores, not the approved ${APPROVED.rows} in ${APPROVED.stores}; nothing deleted`,
		);
	const text = stableStringify(backup);
	const summary = {
		backup: await sha256Hex(text),
		backupTakenAt: backup.takenAt,
		storesRead: ids.length,
		storesBackedUp: backup.stores.length,
		rowsBackedUp: rowsIn(backup.stores),
	};
	if (!saved) {
		await bucket.put(key, text);
		if ((await (await bucket.get(key))?.text()) !== text)
			throw new Error("The backup could not be read back");
		return {
			rows: [{ step: "backup", ...summary }],
			complete: true,
			nextCursor: null,
			store: null,
		};
	}

	const savedRows = new Map(
		backup.stores.map(({ objectId, rows }) => [objectId, rows]),
	);
	if (
		now.some(
			({ objectId, rows }) =>
				stableStringify(rows) !== stableStringify(savedRows.get(objectId)),
		)
	)
		throw new Error("The copies differ from the backup; nothing deleted");
	if (Date.now() >= input.deadline)
		throw new Error("The time for this call is used up; nothing deleted");
	const dropped = await Promise.all(
		now.map(({ objectId, rows }) => runtime.dropHomePageCopies(objectId, rows)),
	);
	const left = await readCopies(runtime, [...savedRows.keys()]);
	return {
		rows: [
			{
				step: "delete",
				...summary,
				storesBefore: now.length,
				rowsBefore: rowsIn(now),
				storesFailed: dropped.filter((count) => typeof count !== "number")
					.length,
				storesLeft: left.length,
				rowsLeft: rowsIn(left),
			},
		],
		complete: left.length === 0,
		nextCursor: null,
		store: null,
	};
}
