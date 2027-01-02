/**
 * One-time clean-up of what a room stored before live copies moved to `copy:`:
 * `live:<outputId>:{meta,order,b:<id>}` and `doc:<outputId>:…` copies, and the
 * `live:<outputId>:r:<id>` records of the editor before them. Nothing reads
 * them. A copy goes, whole and in one write, only when its version numbers show
 * that everything was saved or the caller names a hash of saved content it is
 * identical to. No text is returned. Remove once it has run.
 */
import type {
	RoomOldLiveRecords,
	RoomOldLiveRecordsRequest,
} from "@tedix/api-contract/utils/workspace-room";

export interface OldRecordStorage {
	list(options: {
		prefix: string;
		startAfter?: string;
		limit: number;
	}): Promise<Map<string, unknown>>;
	delete(keys: string[]): Promise<number>;
}

const LIST_PAGE = 64;
/** The most keys one storage call removes, and where a request stops. */
const DELETE_BATCH = 128;

const RECOVERY = /^live:([^:]+):r:[^:]+$/;
const COPY =
	/^(live):([^:]+):(?:meta|order|b:[^:]+)$|^(doc):([^:]+):(?:meta|base:\d+|file:\d+|s:\d+:\d+)$/;

interface Copy {
	layout: "live" | "doc";
	outputId: string;
	keys: string[];
	meta?: unknown;
}

type Meta = Record<string, unknown>;
const record = (value: unknown): Meta | null =>
	value && typeof value === "object" ? (value as Meta) : null;

/** What the copy's own version numbers say; null when they say nothing. */
function savedByNumbers({ layout, meta }: Copy): boolean | null {
	const values = record(meta);
	const [latest, saved] =
		layout === "live"
			? [values?.seq, values?.savedSeq]
			: [values?.version, values?.savedVersion];
	return Number.isFinite(latest) && Number.isFinite(saved)
		? (latest as number) <= (saved as number)
		: null;
}

/** The parts of one stored value, or null when one is missing. */
function joined(
	records: Map<string, unknown>,
	key: string,
	count: number,
): unknown {
	let text = "";
	for (let part = 0; part < count; part++) {
		const value = records.get(`${key}:${part}`);
		if (typeof value !== "string") return null;
		text += value;
	}
	return JSON.parse(text);
}

function liveNodes(records: Map<string, unknown>, prefix: string) {
	const order = records.get(`${prefix}order`);
	if (!Array.isArray(order)) return null;
	const blocks = [...records.keys()].filter((key) =>
		key.startsWith(`${prefix}b:`),
	);
	// A block the order does not name leaves open what the copy held.
	if (blocks.length !== order.length) return null;
	const nodes = order.map(
		(id) => record(records.get(`${prefix}b:${String(id)}`))?.node,
	);
	return nodes.every(Boolean) ? nodes : null;
}

async function docNodes(records: Map<string, unknown>, prefix: string) {
	const meta = record(records.get(`${prefix}meta`));
	const { version, baseVersion, baseParts } = meta ?? {};
	if (
		typeof version !== "number" ||
		typeof baseVersion !== "number" ||
		typeof baseParts !== "number" ||
		baseParts < 1
	)
		return null;
	const [{ documentSchema }, { Step }] = await Promise.all([
		import("@tedix/document-model/schema"),
		import("@tiptap/pm/transform"),
	]);
	const schema = documentSchema();
	const base = joined(records, `${prefix}base`, baseParts);
	if (!Array.isArray(base)) return null;
	let node = schema.nodeFromJSON({ type: "doc", content: base });
	const starts = [...records.keys()]
		.filter((key) => key.startsWith(`${prefix}s:`) && key.endsWith(":0"))
		.sort();
	let at = baseVersion;
	for (const start of starts) {
		const key = start.slice(0, -2);
		if (Number(key.slice(`${prefix}s:`.length)) < baseVersion) continue;
		let count = 0;
		while (records.has(`${key}:${count}`)) count++;
		const row = record(joined(records, key, count));
		if (row?.version !== at || !Array.isArray(row.steps)) return null;
		for (const step of row.steps as { s: unknown }[]) {
			const applied = Step.fromJSON(schema, step.s as never).apply(node);
			if (!applied.doc) return null;
			node = applied.doc;
		}
		at += row.steps.length;
	}
	if (at !== version) return null;
	return (node.toJSON() as { content?: unknown[] }).content ?? [];
}

async function listAll(storage: OldRecordStorage, prefix: string) {
	const records = new Map<string, unknown>();
	let startAfter: string | undefined;
	for (;;) {
		const page = await storage.list({
			prefix,
			limit: LIST_PAGE,
			...(startAfter ? { startAfter } : {}),
		});
		for (const [key, value] of page) {
			startAfter = key;
			records.set(key, value);
		}
		if (page.size < LIST_PAGE) return records;
	}
}

/** A hash of what the copy holds; null when that cannot be told completely. */
async function copyHash(storage: OldRecordStorage, copy: Copy) {
	const prefix = `${copy.layout}:${copy.outputId}:`;
	try {
		const records = await listAll(storage, prefix);
		// Recovery records share the prefix and are not part of the copy.
		for (const key of records.keys())
			if (RECOVERY.test(key)) records.delete(key);
		const nodes =
			copy.layout === "live"
				? liveNodes(records, prefix)
				: await docNodes(records, prefix);
		if (!nodes) return null;
		const { documentHash } =
			await import("@tedix/document-model/old-copy-hash");
		return await documentHash(nodes);
	} catch {
		return null;
	}
}

export async function oldLiveRecords(
	storage: OldRecordStorage,
	request: RoomOldLiveRecordsRequest,
): Promise<RoomOldLiveRecords> {
	const only = request.outputIds && new Set(request.outputIds);
	const recovery: string[] = [];
	const copies = new Map<string, Copy>();
	let otherKeys = 0;
	for (const prefix of ["live:", "doc:"]) {
		let startAfter: string | undefined;
		for (;;) {
			const page = await storage.list({
				prefix,
				limit: LIST_PAGE,
				...(startAfter ? { startAfter } : {}),
			});
			for (const [key, value] of page) {
				startAfter = key;
				const outputId = key.split(":")[1] ?? "";
				if (only && !only.has(outputId)) continue;
				if (RECOVERY.test(key)) recovery.push(key);
				else if (COPY.test(key)) {
					const name = `${prefix}${outputId}`;
					let copy = copies.get(name);
					if (!copy) {
						copy = {
							layout: prefix === "live:" ? "live" : "doc",
							outputId,
							keys: [],
						};
						copies.set(name, copy);
					}
					copy.keys.push(key);
					if (key.endsWith(":meta")) copy.meta = value;
				} else otherKeys++;
			}
			if (page.size < LIST_PAGE) break;
		}
	}

	const result: RoomOldLiveRecords = {
		recoveryRecords: recovery.length,
		oldCopies: copies.size,
		oldCopyKeys: 0,
		savedCopies: 0,
		unsavedOldCopies: 0,
		unreadableCopies: 0,
		otherKeys,
		unsaved: [],
		deletedKeys: 0,
		deletedCopies: 0,
		deletedUnsavedCopies: 0,
		more: false,
	};
	const remove: { keys: string[]; saved: boolean }[] = [];
	for (const copy of copies.values()) {
		result.oldCopyKeys += copy.keys.length;
		const saved = savedByNumbers(copy);
		if (saved === null) result.unreadableCopies++;
		else if (saved) {
			result.savedCopies++;
			remove.push({ keys: copy.keys, saved });
		} else {
			result.unsavedOldCopies++;
			const named = request.identical?.[copy.outputId];
			if (request.delete && !named?.length) continue;
			const hash = await copyHash(storage, copy);
			if (!request.delete)
				result.unsaved.push({ outputId: copy.outputId, hash });
			else if (hash && named?.includes(hash))
				remove.push({ keys: copy.keys, saved });
		}
	}
	if (!request.delete || otherKeys > 0) return result;

	const batch = [...recovery];
	let taken = 0;
	for (const copy of remove) {
		if (batch.length >= DELETE_BATCH) break;
		batch.push(...copy.keys);
		result.deletedCopies++;
		if (!copy.saved) result.deletedUnsavedCopies++;
		taken++;
	}
	// No await between the calls: the room commits them as one write, so no copy
	// is ever left partly removed.
	const writes: Promise<number>[] = [];
	for (let at = 0; at < batch.length; at += DELETE_BATCH)
		writes.push(storage.delete(batch.slice(at, at + DELETE_BATCH)));
	for (const deleted of await Promise.all(writes))
		result.deletedKeys += deleted;
	result.more = taken < remove.length;
	return result;
}
