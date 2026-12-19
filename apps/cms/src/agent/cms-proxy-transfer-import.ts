import { createHash } from "node:crypto";
import type { CmsProxyContext, ToolResult } from "./cms-proxy-runtime";
import {
	authorizeSiteTransfer,
	operationPattern,
	type TransferArgs,
} from "./cms-proxy-transfer-access";
import {
	requestTransfer,
	requestTransferData,
	uploadTransferFile,
} from "./cms-proxy-transfer-client";
import { readSiteTransferManifest } from "./cms-proxy-transfer-export";
import { requireFile } from "./cms-proxy-transfer-files";
import { transferError, transferResult } from "./cms-proxy-transfer-result";

const MAX_PAGE_FILES = 2;

function importIdempotencyKey(
	args: TransferArgs,
	manifestSha256: string,
): string {
	return `tedix-${createHash("sha256")
		.update(
			`${args.sourceSlug}\0${args.targetSlug}\0${args.exportOperationId}\0${manifestSha256}`,
		)
		.digest("hex")}`;
}

export async function createSiteTransferImport(
	ctx: CmsProxyContext,
	args: TransferArgs,
): Promise<ToolResult> {
	let importId = args.importOperationId;
	try {
		const access = await authorizeSiteTransfer(ctx, args);
		const sourceManifest = await readSiteTransferManifest(
			access.source,
			args.exportOperationId,
		);
		let created = false;
		if (!importId) {
			const createdData = await requestTransferData(
				access.target,
				"POST",
				"imports",
				sourceManifest.bytes,
				importIdempotencyKey(args, sourceManifest.sha256),
			);
			const operation = createdData.operation as
				| Record<string, unknown>
				| undefined;
			if (
				typeof operation?.id !== "string" ||
				!operationPattern.test(operation.id)
			)
				throw new Error("Invalid import operation response");
			importId = operation.id;
			created = createdData.created === true;
		}
		const importStatus = await requestTransferData(
			access.target,
			"GET",
			`imports/${importId}`,
		);
		const targetOperation = importStatus.operation as
			| Record<string, unknown>
			| undefined;
		const sourceStatus = await requestTransferData(
			access.source,
			"GET",
			`exports/${args.exportOperationId}`,
		);
		const sourceOperation = sourceStatus.operation as
			| Record<string, unknown>
			| undefined;
		if (
			targetOperation?.state !== "uploading" ||
			targetOperation.packageDigest !== sourceOperation?.packageDigest
		) {
			throw new Error(
				"Target import does not match source export or is past upload phase",
			);
		}
		const limit = Math.min(args.limit ?? MAX_PAGE_FILES, MAX_PAGE_FILES);
		if (!Number.isInteger(limit) || limit < 1)
			throw new Error("Invalid page limit");
		if (args.cursor && args.cursor.length > 2048)
			throw new Error("Invalid cursor");
		const query = new URLSearchParams({ limit: String(limit) });
		if (args.cursor) query.set("cursor", args.cursor);
		const missing = await requestTransferData(
			access.target,
			"GET",
			`imports/${importId}/missing?${query}`,
		);
		if (!Array.isArray(missing.items) || missing.items.length > limit)
			throw new Error("Invalid missing-file page");
		const copied: string[] = [];
		for (const entry of missing.items) {
			requireFile(entry);
			if (
				entry.path.startsWith("index/") &&
				!sourceManifest.index.some(
					(ref) =>
						ref.path === entry.path &&
						ref.bytes === entry.bytes &&
						ref.sha256 === entry.sha256,
				)
			)
				throw new Error("Invalid missing-file page");
			const filePath = entry.path.split("/").map(encodeURIComponent).join("/");
			const source = await requestTransfer(
				access.source,
				"GET",
				`exports/${args.exportOperationId}/files/${filePath}`,
			);
			const upload = await uploadTransferFile(
				access.target,
				`imports/${importId}/files/${filePath}`,
				source,
				entry,
			);
			if (upload.path !== entry.path || upload.bytes !== entry.bytes)
				throw new Error("Upload confirmation mismatch");
			copied.push(entry.path);
		}
		return transferResult({
			sourceSlug: args.sourceSlug,
			targetSlug: args.targetSlug,
			exportOperationId: args.exportOperationId,
			importOperationId: importId,
			created,
			copied,
			nextCursor: missing.nextCursor ?? null,
			phase: "uploading",
		});
	} catch (error) {
		const response = transferError(error);
		if (importId && operationPattern.test(importId)) {
			response.content[0]!.text += `; importOperationId=${importId}`;
		}
		return response;
	}
}
