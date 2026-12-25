import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The receipt fields that routing and machine admission read. */
export type IndexedFields = {
	itemId?: string;
	session?: string;
	phase?: string;
	pid?: number;
	outcome?: string;
	failure?: { category?: string };
	attemptId?: string;
	retentionSettledAt?: number;
	quotaStartedAt?: number;
	telemetry?: { startedAt?: string; finishedAt?: string | null };
	routing?: {
		at?: string;
		executor?: string;
		modelProvider?: string;
		providerKey?: string;
		capacityRefused?: boolean;
	};
};
export type IndexedReceipt = {
	stamp: string;
	modifiedAt: number;
	/** Absent when the file is not valid JSON. */
	receipt?: IndexedFields;
};

/** Files read at once. The event loop runs other work between batches. */
const BATCH = 32;
/** A refresh this recent is not repeated. */
const REFRESH_INTERVAL_MS = 15_000;
/** How old a finished refresh may be and still answer for the files. */
const USABLE_MS = 60_000;

/** Keep only what the readers use, so the index stays small. */
export function indexedFields(row: IndexedFields): IndexedFields {
	return {
		itemId: row.itemId,
		session: row.session,
		phase: row.phase,
		pid: row.pid,
		outcome: row.outcome,
		failure: row.failure && { category: row.failure.category },
		attemptId: row.attemptId,
		retentionSettledAt: row.retentionSettledAt,
		quotaStartedAt: row.quotaStartedAt,
		telemetry: row.telemetry && {
			startedAt: row.telemetry.startedAt,
			finishedAt: row.telemetry.finishedAt,
		},
		routing: row.routing && {
			at: row.routing.at,
			executor: row.routing.executor,
			modelProvider: row.routing.modelProvider,
			providerKey: row.routing.providerKey,
			capacityRefused: row.routing.capacityRefused,
		},
	};
}

export function isReceiptFile(name: string) {
	return name.endsWith(".json") && name !== "health-source.json";
}

export function receiptStamp(file: { mtimeMs: number; size: number }) {
	return `${file.mtimeMs}:${file.size}`;
}

/** Every receipt this process has parsed, per runner directory. */
const directories = new Map<string, Map<string, IndexedReceipt>>();

type Refresh = {
	/** Runner directories the last finished refresh listed. */
	listed: string[];
	startedAt: number;
	finishedAt: number;
	running?: Promise<void>;
	error?: unknown;
};
const refreshes = new Map<string, Refresh>();

export function directoryIndex(directory: string) {
	let index = directories.get(directory);
	if (!index) directories.set(directory, (index = new Map()));
	return index;
}

function absent(error: unknown) {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Visits every receipt file of a runner directory that changed since `known`
 * saw it, reading in small batches so the event loop stays free. A Mac keeps
 * thousands of receipts per runner, and runners start at utility priority: on
 * 25 Dec 2026 one synchronous pass over 18,000 receipts held a dispatcher's
 * event loop for up to two minutes.
 */
export async function readChangedReceipts(
	directory: string,
	known: (name: string) => string | undefined,
	visit: (
		name: string,
		file: { stamp: string; modifiedAt: number },
		text: string,
	) => void,
): Promise<string[]> {
	const names = (
		await readdir(directory).catch((error) => {
			if (absent(error)) return [] as string[];
			throw error;
		})
	).filter(isReceiptFile);
	for (let at = 0; at < names.length; at += BATCH)
		await Promise.all(
			names.slice(at, at + BATCH).map(async (name) => {
				const path = join(directory, name);
				try {
					const found = await stat(path);
					const stamp = receiptStamp(found);
					if (known(name) === stamp) return;
					const text = await readFile(path, "utf8");
					visit(name, { stamp, modifiedAt: found.mtimeMs }, text);
				} catch (error) {
					// Cleanup can remove a receipt between the listing and the read.
					if (!absent(error)) throw error;
				}
			}),
		);
	return names;
}

async function refreshDirectory(directory: string) {
	const index = directoryIndex(directory);
	// A receipt recorded while this runs is not in the listing yet.
	const before = [...index.keys()];
	const names = new Set(
		await readChangedReceipts(
			directory,
			(name) => index.get(name)?.stamp,
			(name, file, text) => {
				let receipt: IndexedFields | undefined;
				try {
					receipt = indexedFields(JSON.parse(text));
				} catch {}
				index.set(name, { ...file, receipt });
			},
		),
	);
	for (const name of before) if (!names.has(name)) index.delete(name);
}

/**
 * Brings the index of every runner directory under `dispatchers` up to date.
 * Callers share a refresh that is running; a recent one is not repeated.
 */
export function refreshReceiptIndex(dispatchers: string): Promise<void> {
	const last = refreshes.get(dispatchers) ?? {
		listed: [],
		startedAt: 0,
		finishedAt: 0,
	};
	refreshes.set(dispatchers, last);
	if (last.running) return last.running;
	if (Date.now() - last.finishedAt < REFRESH_INTERVAL_MS)
		return Promise.resolve();
	const startedAt = Date.now();
	last.running = (async () => {
		try {
			const entries = await readdir(dispatchers, {
				withFileTypes: true,
			}).catch((error) => {
				if (absent(error)) return [];
				throw error;
			});
			const listed = entries
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(dispatchers, entry.name));
			for (const directory of listed) await refreshDirectory(directory);
			last.listed = listed;
			last.startedAt = startedAt;
			last.error = undefined;
		} catch (error) {
			last.error = error;
		} finally {
			last.finishedAt = Date.now();
			last.running = undefined;
		}
	})();
	return last.running;
}

/** The last complete index of all runner directories; throws if it failed. */
export function receiptIndex(dispatchers: string) {
	const last = refreshes.get(dispatchers);
	if (last?.error) throw last.error;
	if (!last?.startedAt) return;
	return {
		startedAt: last.startedAt,
		directories: last.listed.map((directory) => ({
			directory,
			receipts: directoryIndex(directory),
		})),
	};
}

/** A runner directory's receipts when a refresh keeps them current. */
export function currentDirectoryIndex(directory: string) {
	const last = refreshes.get(dirname(directory));
	if (
		!last?.listed.includes(directory) ||
		last.error ||
		(!last.running && Date.now() - last.finishedAt > USABLE_MS)
	)
		return;
	return directoryIndex(directory);
}

/** Shows this process its own write before the next refresh reads it. */
export function recordIndexedReceipt(path: string, receipt: IndexedFields) {
	directories.get(dirname(path))?.set(basename(path), {
		// Never matches a file, so the next refresh reads the receipt again.
		stamp: "",
		modifiedAt: Date.now(),
		receipt: indexedFields(receipt),
	});
}
