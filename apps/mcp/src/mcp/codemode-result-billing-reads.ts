/**
 * Counts saved Code Mode results that name a billing read, or quote its answer
 * (Work bb615848). A result opens for its own caller during 30 minutes and for
 * nobody after that, so nothing is changed here. No text leaves this function.
 */
import type { SavedResultCounts } from "@tedix/api-contract/schemas/saved-result-counts";
import { cleanSavedText } from "@tedix/api-contract/utils/withhold-quoting-rows";
import { namesBillingRead } from "@tedix/api-contract/utils/withheld-billing";
import { CODEMODE_RESULT_PREFIX } from "./codemode-result-store";

const PAGE_FILES = 300;
/** Requests of customers share this Worker's memory: few files at a time. */
const CONCURRENCY = 6;
/** A longer result that names a read is reported, not judged. */
const JUDGED_BYTES = 2 * 1024 * 1024;
/** Longer than any tool name, so a name across two chunks is found. */
const OVERLAP = 100;

async function streamNamesRead(
	stream: ReadableStream<Uint8Array>,
): Promise<boolean> {
	const decoder = new TextDecoder();
	let tail = "";
	// Leaving the loop early also ends the download.
	for await (const chunk of stream) {
		const text = tail + decoder.decode(chunk, { stream: true });
		if (namesBillingRead(text)) return true;
		tail = text.slice(-OVERLAP);
	}
	return false;
}

export async function countSavedResults(
	bucket: Pick<R2Bucket, "get" | "list">,
	cursor: string | undefined,
): Promise<SavedResultCounts> {
	const page = await bucket.list({
		prefix: `${CODEMODE_RESULT_PREFIX}/`,
		limit: PAGE_FILES,
		...(cursor && { startAfter: cursor }),
	});
	const counts = { filesRead: 0, rows: 0, quoting: 0, skipped: 0, failed: 0 };
	const named: string[] = [];
	const queue = [...page.objects];
	const read = async () => {
		for (let file = queue.shift(); file; file = queue.shift()) {
			try {
				const saved = await bucket.get(file.key);
				counts.filesRead++;
				if (!saved || !(await streamNamesRead(saved.body))) continue;
				counts.rows++;
				if (file.size > JUDGED_BYTES) counts.skipped++;
				else named.push(file.key);
			} catch {
				counts.failed++;
			}
		}
	};
	await Promise.all(Array.from({ length: CONCURRENCY }, read));
	// One text at a time is held in full.
	for (const key of named)
		try {
			const text = await (await bucket.get(key))?.text();
			if (text !== undefined && cleanSavedText(text) !== text) counts.quoting++;
		} catch {
			counts.failed++;
		}
	return {
		...counts,
		next: page.truncated ? (page.objects.at(-1)?.key ?? null) : null,
	};
}
