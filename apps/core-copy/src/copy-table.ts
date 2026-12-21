import type {
	CopyReceipt,
	CopyState,
} from "../../../scripts/db/core-copy-types.ts";
import {
	copyPages,
	keysetSource,
	verifyCopy,
} from "../../../scripts/db/core-copy.ts";
import {
	asCopyTable,
	blankedRead,
	highWater,
	HOT_WINDOW_FROM,
	HOT_WINDOW_TABLES,
	hotStartRowid,
	isD1Overloaded,
	LARGE_ROW_PAGE_SIZES,
	PAGE_SIZE,
	PAUSE_MS,
	probePageSize,
	wait,
	type CopyPorts,
} from "./copy-source.ts";
import { planTable } from "./plan.ts";
import type { TableProgress } from "./store.ts";

export interface CopyResult {
	table: string;
	done: boolean;
	pages: number;
	status: TableProgress["status"];
	lastError?: string;
}

/**
 * Runs one table until done, a page budget is hit, or D1 reports overloaded.
 * The checkpoint in KV is the resume point; a repeat call continues where the
 * last accepted page left off.
 */
export async function copyTable(
	ports: CopyPorts,
	tableName: string,
	options: { maxPages?: number; pageSize?: number } = {},
): Promise<CopyResult> {
	const entry = planTable(tableName);
	if (!entry) throw new Error(`Unknown copy table: ${tableName}`);
	const table = asCopyTable(entry);
	const { store } = ports;
	const existing = await store.tableProgress(tableName);
	let latest = existing?.state;
	// Receipts kept inline by an earlier version stay in the state; new ones
	// go to their own keys after them.
	let count = existing?.pages ?? 0;
	// The size is part of a table's checkpoint, so it is chosen before the
	// first page. A table whose listed size dropped below the one it started
	// with starts over: every write is an upsert, so copying rows again is
	// safe, and later receipts overwrite the earlier ones by index.
	const stored =
		latest !== undefined ? (existing?.pageSize ?? PAGE_SIZE) : undefined;
	const listed = options.pageSize ?? LARGE_ROW_PAGE_SIZES[tableName];
	if (stored !== undefined && listed !== undefined && listed < stored) {
		latest = undefined;
		count = 0;
	}
	const pageSize =
		latest !== undefined
			? stored!
			: (listed ?? (await probePageSize(ports, tableName)));
	const water =
		latest !== undefined && existing?.highWater !== undefined
			? existing.highWater
			: await highWater(ports, tableName);
	const hotColumn = HOT_WINDOW_TABLES[tableName];
	const startRowid = !hotColumn
		? undefined
		: latest !== undefined && existing?.startRowid !== undefined
			? existing.startRowid
			: await hotStartRowid(ports, tableName, hotColumn, water);
	const source = keysetSource({
		id: `core-copy/${tableName}`,
		table: tableName,
		read: blankedRead(ports, entry),
		highWater: water,
		...(hotColumn
			? {
					afterRowid: startRowid,
					hot: { column: hotColumn, from: HOT_WINDOW_FROM },
				}
			: {}),
	});
	const now = () => new Date().toISOString();
	let pending = false;
	const onReceipt = async (receipt: CopyReceipt) => {
		// Written at the next index; it only counts once the state is saved,
		// so a failed save rewrites the same index on resume.
		await store.putReceipt(tableName, count, receipt);
		pending = true;
	};
	const progress = (
		status: TableProgress["status"],
		state: CopyState | undefined,
		lastError?: string,
	): TableProgress => ({
		table: tableName,
		status,
		highWater: water,
		...(startRowid !== undefined ? { startRowid } : {}),
		pages: count,
		pageSize,
		state,
		...(lastError ? { lastError } : {}),
		updatedAt: now(),
	});
	const save = async (next: CopyState) => {
		if (pending) {
			count += 1;
			pending = false;
		}
		latest = next;
		await store.putTableProgress(progress("running", next));
	};
	try {
		const result = await copyPages({
			table,
			source,
			query: ports.copyQuery ?? ports.query,
			state: latest,
			save,
			onReceipt,
			insertOnly: await store.insertOnly(tableName),
			pageSize,
			pauseMs: PAUSE_MS,
			maxPages: options.maxPages,
			wait: ports.wait ?? wait,
		});
		const status = result.done ? "done" : "running";
		await store.putTableProgress(progress(status, result));
		return { table: tableName, done: result.done, pages: count, status };
	} catch (error) {
		const overloaded = isD1Overloaded(error);
		const message = error instanceof Error ? error.message : String(error);
		if (/different copy plan/.test(message)) {
			// The saved checkpoint no longer matches this table's plan (its page
			// size changed). Start the table over: writes are upserts.
			await store.putTableProgress({
				table: tableName,
				status: "pending",
				pages: 0,
				lastError: message,
				updatedAt: now(),
			});
			return { table: tableName, done: false, pages: 0, status: "pending" };
		}
		await store.putTableProgress(
			progress(overloaded ? "paused" : "error", latest, message),
		);
		if (overloaded) {
			// The run keeps going: the next cron tick
			// resumes this table from its checkpoint.
			await store.setRunState({
				mode: "running",
				note: `D1 refused a read during ${tableName} at ${now()}; resuming next tick`,
				updatedAt: now(),
			});
		}
		return {
			table: tableName,
			done: false,
			pages: count,
			status: overloaded ? "paused" : "error",
			lastError: message,
		};
	}
}

/** POST /verify: checks the Postgres rows against the page receipts only. */
export async function verifyTable(
	ports: CopyPorts,
	tableName: string,
	options: { fromPage?: number } = {},
): Promise<{ table: string; verified: boolean; pages: number }> {
	const entry = planTable(tableName);
	if (!entry) throw new Error(`Unknown copy table: ${tableName}`);
	const progress = await ports.store.tableProgress(tableName);
	if (!progress?.state)
		throw new Error(`No checkpoint for ${tableName}; copy it first`);
	const table = asCopyTable(entry);
	const inline = progress.state.pages;
	if (inline.length) await verifyCopy(table, ports.query, progress.state);
	for (
		let index = options.fromPage ?? inline.length;
		index < progress.pages;
		index += 1
	) {
		const receipt = await ports.store.receipt(tableName, index);
		if (!receipt) throw new Error(`Missing receipt ${index} for ${tableName}`);
		await verifyCopy(table, ports.query, {
			...progress.state,
			pages: [receipt],
		});
	}
	// Only a finished table is "verified"; the cron skips verified tables,
	// so checking a partial copy must not end it.
	if (progress.state.done)
		await ports.store.putTableProgress({
			...progress,
			status: "verified",
			updatedAt: new Date().toISOString(),
		});
	return { table: tableName, verified: true, pages: progress.pages };
}
