import { createHash } from "node:crypto";

export interface HistoryBucket {
	list(options: { prefix: string; continuationToken?: string }): Promise<{
		contents?: { key: string }[];
		isTruncated?: boolean;
		nextContinuationToken?: string;
	}>;
	get(key: string): Promise<Uint8Array>;
	put(key: string, bytes: Uint8Array): Promise<void>;
}

export const digest = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

export const evidencePrefix = (organization: string) =>
	`change-record-evidence/v1/${encodeURIComponent(organization)}/`;

export async function* objectKeys(bucket: HistoryBucket, prefix: string) {
	let continuationToken: string | undefined;
	const seen = new Set<string>();
	do {
		const page = await bucket.list({ prefix, continuationToken });
		for (const { key } of page.contents ?? []) {
			if (!key.startsWith(prefix))
				throw new Error("Object tenant prefix mismatch");
			yield key;
		}
		if (!page.isTruncated) break;
		const next = page.nextContinuationToken;
		if (!next || seen.has(next))
			throw new Error("Object pagination did not advance");
		seen.add(next);
		continuationToken = next;
	} while (true);
}
