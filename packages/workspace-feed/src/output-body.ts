import { canonicalizeStoredOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { SheetBlockBucket } from "./sheet-block-chunks";
import {
	sheetBlockManifest,
	type SheetBlockManifest,
} from "./sheet-block-manifest";
import { storeSheetBlocks } from "./sheet-block-store";
import { readSheetBlocks } from "./sheet-blocks";

/**
 * The stored form of a revision body carries the one content shape. A body
 * written before rich text, workbook or deck was stored gets the missing
 * field built from its projection and the whole body is stored again, so the
 * next read is already canonical. Sheet chunk manifests whose embedded
 * content predates the workbook are reassembled, canonicalized and chunked
 * again. Returns the replacement body, or null when the stored body is
 * already canonical (or is not output content at all).
 */
export async function canonicalizeStoredOutputBody(
	bucket: SheetBlockBucket,
	organizationId: string,
	body: string,
): Promise<string | null> {
	const manifest = sheetBlockManifest(body);
	if (manifest) {
		if (manifest.content.workbook) return null;
		const assembled = await readSheetBlocks(bucket, organizationId, manifest);
		const { canonical, content } = canonicalizeStoredOutputContent(assembled);
		if (!canonical) return null;
		return JSON.stringify(
			await storeSheetBlocks(
				bucket,
				organizationId,
				content as SheetBlockManifest["content"],
			),
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	const { canonical, content } = canonicalizeStoredOutputContent(parsed);
	return canonical ? JSON.stringify(content) : null;
}
