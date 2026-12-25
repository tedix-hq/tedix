import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
	isReceiptFile,
	readChangedReceipts,
	receiptStamp,
} from "./receipt-index";

/** The receipt fields that health reports and storage cleanup read. */
const FIELDS = [
	"phase",
	"outcome",
	"pid",
	"repo",
	"session",
	"attemptId",
	"retentionSettledAt",
	"nativeActivity",
	"completionPending",
	"retryAt",
	"runRetryAt",
	"completionRetryAt",
	"waitRetryAt",
	"waitResponseId",
	"waitReleasedAt",
	"admissionState",
	"held",
] as const;

export type ReceiptRecord = Partial<
	Record<(typeof FIELDS)[number], unknown>
> & {
	hasT3Turn: boolean;
	modelProvider?: unknown;
	resultOutcome?: unknown;
};

interface CachedRecord {
	stamp: string;
	modifiedAt: number;
	/** Absent when the file is not a JSON object. */
	record?: Readonly<ReceiptRecord>;
}

/** Every receipt this process has read, per runner directory. */
const directories = new Map<string, Map<string, CachedRecord>>();

function cached(directory: string) {
	let records = directories.get(directory);
	if (!records) directories.set(directory, (records = new Map()));
	return records;
}

function parsed(text: string): ReceiptRecord | undefined {
	let row: unknown;
	try {
		row = JSON.parse(text);
	} catch {
		return;
	}
	if (!isRecord(row)) return;
	const record: ReceiptRecord = {
		hasT3Turn: !!row.t3Turn && typeof row.t3Turn === "object",
		modelProvider: isRecord(row.routing)
			? row.routing.modelProvider
			: undefined,
		resultOutcome: isRecord(row.laneResult)
			? row.laneResult.outcome
			: undefined,
	};
	for (const field of FIELDS)
		if (row[field] !== undefined) record[field] = row[field];
	return record;
}

function dropRemoved(records: Map<string, CachedRecord>, names: string[]) {
	const present = new Set(names);
	for (const name of records.keys())
		if (!present.has(name)) records.delete(name);
}

/**
 * The receipts of a runner directory. A Mac keeps thousands of them and the
 * supervisor asks for them every few seconds, so only a changed file is read
 * again. Throws when the directory cannot be listed.
 */
export function receiptRecords(
	directory: string,
): ReadonlyMap<string, CachedRecord> {
	const records = cached(directory);
	const names = readdirSync(directory).filter(isReceiptFile);
	for (const name of names) {
		const path = join(directory, name);
		try {
			const found = statSync(path);
			const stamp = receiptStamp(found);
			if (records.get(name)?.stamp === stamp) continue;
			records.set(name, {
				stamp,
				modifiedAt: found.mtimeMs,
				record: parsed(readFileSync(path, "utf8")),
			});
		} catch {
			records.delete(name);
		}
	}
	dropRemoved(records, names);
	return records;
}

/** Reads changed receipts of every runner without holding the event loop. */
export async function warmReceiptRecords(dispatchers: string): Promise<void> {
	const entries = await readdir(dispatchers, { withFileTypes: true }).catch(
		() => [],
	);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const directory = join(dispatchers, entry.name);
		const records = cached(directory);
		await readChangedReceipts(
			directory,
			(name) => records.get(name)?.stamp,
			(name, file, text) => {
				records.set(name, { ...file, record: parsed(text) });
			},
		);
	}
}
