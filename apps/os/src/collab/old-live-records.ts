/**
 * One-time clean-up of what a room stored before live copies moved to `copy:`:
 * `live:<outputId>:{meta,order,b:<id>}` and `doc:<outputId>:…` copies, and the
 * `live:<outputId>:r:<id>` records of the editor before them. Nothing reads
 * them. Only keys and the version numbers of a copy are looked at; no text is
 * returned. Remove once it has run.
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
/** The most keys one request removes. */
const DELETE_BATCH = 128;

const RECOVERY = /^live:([^:]+):r:[^:]+$/;
const COPY =
	/^(live):([^:]+):(?:meta|order|b:[^:]+)$|^(doc):([^:]+):(?:meta|base:\d+|file:\d+|s:\d+:\d+)$/;

const isUnsaved = (value: unknown) => {
	const meta = value as {
		seq?: number;
		savedSeq?: number;
		version?: number;
		savedVersion?: number;
	};
	return (
		(meta.seq ?? meta.version ?? 0) > (meta.savedSeq ?? meta.savedVersion ?? 0)
	);
};

export async function oldLiveRecords(
	storage: OldRecordStorage,
	request: RoomOldLiveRecordsRequest,
): Promise<RoomOldLiveRecords> {
	const only = request.outputIds && new Set(request.outputIds);
	const recovery: string[] = [];
	const copyKeys: string[] = [];
	const copies = new Set<string>();
	let unsavedOldCopies = 0;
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
					copyKeys.push(key);
					copies.add(`${prefix}${outputId}`);
					if (key.endsWith(":meta") && isUnsaved(value)) unsavedOldCopies++;
				} else otherKeys++;
			}
			if (page.size < LIST_PAGE) break;
		}
	}
	const found = [...recovery, ...copyKeys];
	const batch =
		request.delete && otherKeys === 0 ? found.slice(0, DELETE_BATCH) : [];
	const deletedKeys = batch.length ? await storage.delete(batch) : 0;
	return {
		recoveryRecords: recovery.length,
		oldCopies: copies.size,
		oldCopyKeys: copyKeys.length,
		unsavedOldCopies,
		otherKeys,
		deletedKeys,
		more: batch.length > 0 && found.length > batch.length,
	};
}
