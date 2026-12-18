import {
	type D1RetentionArchiveReadResult,
	type D1RetentionArchiveReceipt,
	D1RetentionArchiveReceiptSchema,
} from "@tedix/api-contract/schemas/d1-retention-archive";
import { D1_RETENTION_PLATFORM_ARCHIVE_OWNER } from "@tedix/db/queries/d1-retention-rows";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { fencedOrganizationBucket } from "./organization-storage-write";

export const D1_ARCHIVE_PREFIX = "d1-archive/v1/";
export const D1_ARCHIVE_RECEIPT_FAMILY = "d1-archive-receipts";

function organizationPrefix(
	prefix: string,
	table: string,
	organizationId: string,
) {
	return `${prefix}${table}/${encodeURIComponent(organizationId)}/`;
}

function receiptPrefix(table: string, organizationId: string, runId: string) {
	return `${organizationPrefix(`${D1_ARCHIVE_RECEIPT_FAMILY}/v1/`, table, organizationId)}${runId}/`;
}

export async function archiveRowCohort(
	ids: readonly unknown[],
	ndjson: string,
) {
	const [rowIdsSha256, rowContentsSha256] = await Promise.all([
		sha256Hex(JSON.stringify(ids)),
		sha256Hex(ndjson),
	]);
	return { rowCount: ids.length, rowIdsSha256, rowContentsSha256 };
}

export async function writeD1RetentionArchiveReceipt(
	bucket: R2Bucket,
	receipt: D1RetentionArchiveReceipt,
): Promise<void> {
	const body = new TextEncoder().encode(JSON.stringify(receipt));
	const digest = await sha256Hex(body);
	const key = `${receiptPrefix(receipt.table, receipt.organizationId, receipt.runId)}${digest}.json`;
	await fencedOrganizationBucket(bucket, receipt.organizationId).put(
		key,
		body,
		{
			sha256: digest,
			onlyIf: { etagDoesNotMatch: "*" },
		},
	);
}

/** One single-row trace receipt per correlation id, beside the run receipts. */
export function d1RetentionRowTraceReceiptKey(
	table: string,
	organizationId: string,
	correlationId: string,
): string {
	return `${receiptPrefix(table, organizationId, correlationId)}row-trace.json`;
}

/** Store a trace receipt once; false when its correlation id already has one. */
export async function writeD1RetentionRowTraceReceipt(
	bucket: R2Bucket,
	key: string,
	organizationId: string,
	receipt: object,
): Promise<boolean> {
	const body = new TextEncoder().encode(JSON.stringify(receipt));
	const written = await fencedOrganizationBucket(bucket, organizationId).put(
		key,
		body,
		{
			sha256: await sha256Hex(body),
			onlyIf: { etagDoesNotMatch: "*" },
			httpMetadata: { contentType: "application/json" },
		},
	);
	return written !== null;
}

export class D1RetentionArchiveStorageError extends Error {
	constructor(cause: unknown) {
		super("Retention archive storage read failed", { cause });
		this.name = "D1RetentionArchiveStorageError";
	}
}

async function readArchiveStorage<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		throw new D1RetentionArchiveStorageError(error);
	}
}

// Leave room for row parsing and cohort hashing within the Worker's memory limit.
const MAX_DECOMPRESSED_ARCHIVE_BYTES = 16 * 1024 * 1024;

async function readArchiveNdjson(bytes: ArrayBuffer): Promise<string | null> {
	const reader = new Blob([bytes])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	const decoder = new TextDecoder();
	const chunks: string[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_DECOMPRESSED_ARCHIVE_BYTES) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(decoder.decode(value, { stream: true }));
		}
		chunks.push(decoder.decode());
		return chunks.join("");
	} finally {
		reader.releaseLock();
	}
}

async function verifyArchive(
	bucket: Pick<R2Bucket, "get">,
	receipt: D1RetentionArchiveReceipt,
): Promise<NonNullable<D1RetentionArchiveReadResult["readback"]>> {
	const object = await readArchiveStorage(() => bucket.get(receipt.objectKey));
	if (!object) return { status: "missing" };
	if (object.size !== receipt.compressedBytes)
		return { status: "size_mismatch", compressedBytes: object.size };
	const bytes = await readArchiveStorage(() => object.arrayBuffer());
	const sha256 = await sha256Hex(bytes);
	if (sha256 !== receipt.sha256) return { status: "checksum_mismatch", sha256 };
	let ndjson: string;
	let ids: unknown[];
	try {
		const text = await readArchiveNdjson(bytes);
		if (text === null || !text.endsWith("\n"))
			return { status: "invalid_rows", sha256 };
		ndjson = text;
		ids = ndjson
			.slice(0, -1)
			.split("\n")
			.map((line) => {
				const row = JSON.parse(line);
				if (
					typeof row?.id !== "string" &&
					(typeof row?.id !== "number" || !Number.isFinite(row.id))
				)
					throw new Error("Invalid archive row identity");
				return row.id;
			});
	} catch {
		return { status: "invalid_rows", sha256 };
	}
	const cohort = await archiveRowCohort(ids, ndjson);
	const matches =
		cohort.rowCount === receipt.cohort.rowCount &&
		cohort.rowIdsSha256 === receipt.cohort.rowIdsSha256 &&
		cohort.rowContentsSha256 === receipt.cohort.rowContentsSha256;
	return { status: matches ? "verified" : "cohort_mismatch", sha256, cohort };
}

/** Verify one object per request. Keys are resolved from the caller's tenant and run. */
export async function readD1RetentionArchiveReceipt(
	bucket: Pick<R2Bucket, "get" | "list">,
	organizationId: string,
	input: { scheduledTime: number; table: string; cursor?: string },
): Promise<D1RetentionArchiveReadResult> {
	if (organizationId === D1_RETENTION_PLATFORM_ARCHIVE_OWNER)
		return { receipt: null, readback: null, nextCursor: null };

	const runId = `cron-${input.scheduledTime}`;
	const prefix = receiptPrefix(input.table, organizationId, runId);
	const page = await readArchiveStorage(() =>
		bucket.list({ prefix, limit: 1, cursor: input.cursor }),
	);
	const nextCursor = page.truncated ? page.cursor : null;
	const entry = page.objects[0];
	if (!entry) return { receipt: null, readback: null, nextCursor };
	if (
		!entry.key.startsWith(prefix) ||
		!/^[a-f0-9]{64}\.json$/.test(entry.key.slice(prefix.length))
	)
		throw new Error("Invalid archive receipt key");
	const object = await readArchiveStorage(() => bucket.get(entry.key));
	if (!object) return { receipt: null, readback: null, nextCursor };
	const bytes = await readArchiveStorage(() => object.arrayBuffer());
	if ((await sha256Hex(bytes)) !== entry.key.slice(prefix.length, -5))
		throw new Error("Invalid archive receipt checksum");
	const receipt = D1RetentionArchiveReceiptSchema.parse(
		JSON.parse(new TextDecoder().decode(bytes)),
	);
	const archivePrefix = organizationPrefix(
		D1_ARCHIVE_PREFIX,
		input.table,
		organizationId,
	);
	const archivePath = receipt.objectKey.slice(archivePrefix.length);
	if (
		receipt.organizationId !== organizationId ||
		receipt.table !== input.table ||
		receipt.runId !== runId ||
		receipt.scheduledAt !== new Date(input.scheduledTime).toISOString() ||
		!receipt.objectKey.startsWith(archivePrefix) ||
		!/^(?:\d{4}-\d{2}-\d{2}|unknown-day)\/[^/]+$/.test(archivePath) ||
		!archivePath.endsWith(`-${receipt.sha256}.ndjson.gz`)
	)
		throw new Error("Archive receipt is out of scope");
	return {
		receipt,
		readback: await verifyArchive(bucket, receipt),
		nextCursor,
	};
}
