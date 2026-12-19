import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";
import {
	authorizeSiteTransfer,
	type TransferArgs,
} from "./cms-proxy-transfer-access";
import {
	requestTransfer,
	requestTransferData,
} from "./cms-proxy-transfer-client";
import { boundedBytes, requireFile } from "./cms-proxy-transfer-files";
import { transferError, transferResult } from "./cms-proxy-transfer-result";

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

export async function readSiteTransferManifest(
	source: CmsProxyContext,
	id: string,
): Promise<{
	bytes: Uint8Array<ArrayBuffer>;
	sha256: string;
	files: number;
	index: Array<{ path: string; bytes: number; sha256: string }>;
}> {
	const status = await requestTransferData(source, "GET", `exports/${id}`);
	const operation = status.operation as Record<string, unknown> | undefined;
	if (
		operation?.state !== "complete" ||
		typeof operation.packageDigest !== "string"
	)
		throw new Error("Source export is not complete");
	const response = await requestTransfer(
		source,
		"GET",
		`exports/${id}/manifest`,
	);
	const bytes = await boundedBytes(response, MAX_MANIFEST_BYTES);
	const raw: unknown = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
	if (!raw || typeof raw !== "object")
		throw new Error("Invalid export manifest");
	const data = raw as Record<string, unknown>;
	const files = data.files as Record<string, unknown> | undefined;
	if (
		data.format !== "emdash-site-package" ||
		data.formatVersion !== "1" ||
		data.profile !== "full-transfer" ||
		!files ||
		!Number.isSafeInteger(files.count) ||
		(files.count as number) < 0 ||
		(files.count as number) > 1_000_000 ||
		!Number.isSafeInteger(files.totalBytes) ||
		(files.totalBytes as number) < 0 ||
		!Array.isArray(data.index) ||
		data.index.length > 1000
	) {
		throw new Error("Invalid export manifest file index");
	}
	const index = data.index as Array<{
		path: string;
		bytes: number;
		sha256: string;
		entries: number;
	}>;
	let entries = 0;
	for (const [sequence, entry] of index.entries()) {
		requireFile(entry);
		if (
			entry.path !== `index/${String(sequence).padStart(6, "0")}.ndjson` ||
			entry.bytes > 4 * 1024 * 1024 ||
			!Number.isSafeInteger(entry.entries) ||
			entry.entries < 0 ||
			entry.entries > 1000
		)
			throw new Error("Invalid export manifest file index");
		entries += entry.entries;
	}
	if (entries !== files.count)
		throw new Error("Invalid export manifest file index");
	return {
		bytes,
		sha256: response.headers.get("ETag")!.slice(1, -1),
		files: files.count as number,
		index,
	};
}

export async function prepareSiteTransferExport(
	ctx: CmsProxyContext,
	args: TransferArgs,
): Promise<ToolResult> {
	try {
		const access = await authorizeSiteTransfer(ctx, args);
		const data = await readSiteTransferManifest(
			access.source,
			args.exportOperationId,
		);
		return transferResult({
			sourceSlug: args.sourceSlug,
			targetSlug: args.targetSlug,
			exportOperationId: args.exportOperationId,
			manifestBytes: data.bytes.byteLength,
			manifestSha256: data.sha256,
			files: data.files,
		});
	} catch (error) {
		return transferError(error);
	}
}
