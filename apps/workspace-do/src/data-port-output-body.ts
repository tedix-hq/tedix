import { canonicalizeStoredOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	sheetBlockManifest,
	type SheetBlockManifest,
} from "@tedix/workspace-feed/sheet-block-manifest";
import { storeSheetBlocks } from "@tedix/workspace-feed/sheet-block-store";
import { readSheetBlocks } from "@tedix/workspace-feed/sheet-blocks";
import { fencedOutputBodyBucket } from "./output-storage-fence";

export type OutputBodyBucket = Pick<R2Bucket, "get" | "put">;

/** Same key the core API writes, so one body serves both planes. */
export function outputRevisionBodyKey(organizationId: string, sha256: string) {
	if (
		!organizationId ||
		/[/\\]/.test(organizationId) ||
		[...organizationId].some((c) => c.charCodeAt(0) < 0x20)
	)
		throw new Error("Invalid output body organization");
	if (!/^[a-f0-9]{64}$/.test(sha256))
		throw new Error("Invalid output body digest");
	return `os-output-revisions/v1/${organizationId}/${sha256}.gz`;
}

export async function storeOutputBody(
	bucket: OutputBodyBucket,
	organizationId: string,
	content: string,
	previous?: SheetBlockManifest,
) {
	bucket = fencedOutputBodyBucket(bucket, organizationId);
	let parsed;
	try {
		parsed = JSON.parse(content);
	} catch {
		/* Plain text bodies remain valid. */
	}
	const { canonical, content: canonicalContent } =
		canonicalizeStoredOutputContent(parsed);
	if (canonical) {
		parsed = canonicalContent;
		content = JSON.stringify(canonicalContent);
	}
	if (parsed?.kind === "sheet")
		content = JSON.stringify(
			await storeSheetBlocks(bucket, organizationId, parsed, previous),
		);
	const bytes = new TextEncoder().encode(content);
	const contentSha256 = await sha256Hex(bytes);
	const bodyR2Key = outputRevisionBodyKey(organizationId, contentSha256);
	const compressed = await new Response(
		new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
	await bucket.put(bodyR2Key, compressed);
	return { contentSha256, contentBytes: bytes.byteLength, bodyR2Key };
}

export async function readStoredBody(
	bucket: OutputBodyBucket,
	row: OsOutputRevisionRow,
): Promise<string> {
	if (row.content) return row.content;
	if (!row.bodyR2Key || !row.contentSha256)
		throw new Error("Output revision body is unavailable");
	if (
		row.bodyR2Key !==
		outputRevisionBodyKey(row.organizationId, row.contentSha256)
	)
		throw new Error(
			"Output revision body key does not match its organization and digest",
		);
	const object = await bucket.get(row.bodyR2Key);
	if (!object) throw new Error("Output revision body object is missing");
	const bytes = await new Response(
		new Blob([await object.arrayBuffer()])
			.stream()
			.pipeThrough(new DecompressionStream("gzip")),
	).arrayBuffer();
	if ((await sha256Hex(bytes)) !== row.contentSha256)
		throw new Error("Output revision body digest mismatch");
	if (row.contentBytes != null && bytes.byteLength !== row.contentBytes)
		throw new Error("Output revision body length mismatch");
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		bytes,
	);
}

export async function readOutputBody(
	bucket: OutputBodyBucket,
	row: OsOutputRevisionRow,
	storedContent?: string,
): Promise<string> {
	const started = performance.now();
	const content = storedContent ?? (await readStoredBody(bucket, row));
	const manifest = sheetBlockManifest(content);
	if (!manifest) return content;
	const storageMs = Math.round(performance.now() - started);
	console.info({
		event: "os_output_sheet_body_read_start",
		outputId: row.outputId,
		revisionId: row.id,
		storageMs,
	});
	const body = JSON.stringify(
		await readSheetBlocks(bucket, row.organizationId, manifest),
	);
	console.info({
		event: "os_output_sheet_body_read",
		outputId: row.outputId,
		revisionId: row.id,
		storageMs,
		totalMs: Math.round(performance.now() - started),
	});
	return body;
}
