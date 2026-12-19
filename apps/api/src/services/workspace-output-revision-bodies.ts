import { ORPCError } from "@orpc/server";
import { canonicalizeStoredOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { sheetBlockManifest } from "@tedix/workspace-feed/sheet-block-manifest";
import { requireSavableText } from "../lib/savable-text";
import {
	externalizeOutputAssets,
	type OutputAssetBucket,
} from "./os-output-assets";
import {
	readOutputRevisionStorage,
	storeOutputRevisionBody,
	type OutputBodyBucket,
} from "./os-output-revision-body-store";
import * as outputs from "./workspace-output-storage-reads";

/** Persist this in the revision row after the body has been stored in R2. */
export const INLINE_BODY_OFFLOADED = "";

export type OutputStorageBucket = OutputBodyBucket &
	Pick<OutputAssetBucket, "get" | "put" | "head" | "list">;

/** Every new revision passes here, so one file cannot grow without bound. */
function requireStorableBody(content: string) {
	const bytes = new TextEncoder().encode(content);
	if (bytes.length > OS_OUTPUT_CONTENT_MAX_BYTES)
		throw new ORPCError("BAD_REQUEST", {
			message: `This file is over the ${OS_OUTPUT_CONTENT_MAX_BYTES / 1_000_000} MB limit. Remove or shrink large images.`,
		});
	return bytes;
}

/** Store embedded images as file assets before writing the revision body. */
export async function storeRevisionBody(
	bucket: OutputStorageBucket,
	revision: { organizationId: string; outputId: string; content: string },
	previous?: OsOutputRevisionRow,
	db?: Parameters<typeof outputs.getOsOutput>[0],
) {
	let decoded: unknown = revision.content;
	let isJson = false;
	try {
		decoded = JSON.parse(revision.content);
		isJson = true;
	} catch {
		// Existing callers also store plain text bodies.
	}
	// Bodies written before a field was stored get it built from their
	// projection here, so everything below stores the one content shape.
	const { canonical, content: canonicalContent } =
		canonicalizeStoredOutputContent(decoded);
	if (canonical) {
		decoded = canonicalContent;
		revision = { ...revision, content: JSON.stringify(canonicalContent) };
	}
	const sheet =
		typeof decoded === "object" &&
		decoded !== null &&
		"kind" in decoded &&
		decoded.kind === "sheet";
	if (sheet && !previous && db) {
		const output = await outputs.getOsOutput(db, {
			organizationId: revision.organizationId,
			outputId: revision.outputId,
		});
		if (output?.currentRevisionId)
			previous = await outputs.getOsOutputRevision(db, {
				organizationId: revision.organizationId,
				workspaceId: output.workspaceId ?? undefined,
				revisionId: output.currentRevisionId,
			});
	}
	// Verified bytes already belong to this file; CAS still checks the revision
	// and merges source requirements in the workspace object.
	if (
		previous?.organizationId === revision.organizationId &&
		previous.outputId === revision.outputId &&
		previous.content === revision.content &&
		previous.bodyR2Key &&
		previous.contentSha256 &&
		previous.contentBytes === requireStorableBody(revision.content).byteLength
	) {
		return {
			content: revision.content,
			parsedContent: isJson ? decoded : undefined,
			body: {
				bodyR2Key: previous.bodyR2Key,
				contentSha256: previous.contentSha256,
				contentBytes: previous.contentBytes,
			},
		};
	}
	// JSON escapes preserve lone surrogates; inspect before any body or asset write.
	requireSavableText({ content: decoded });
	const content = await externalizeOutputAssets(
		{ organizationId: revision.organizationId, outputId: revision.outputId },
		revision.content,
		bucket,
	);
	const bytes = requireStorableBody(content);
	// Reuse the verified, durable base body; revision CAS still guards the save.
	const reusable =
		previous?.organizationId === revision.organizationId &&
		previous.outputId === revision.outputId &&
		previous.content === content &&
		previous.bodyR2Key &&
		previous.contentSha256 &&
		previous.contentBytes === bytes.byteLength;
	return {
		content,
		parsedContent: isJson
			? content === revision.content
				? decoded
				: JSON.parse(content)
			: undefined,
		body:
			reusable && previous
				? {
						bodyR2Key: previous.bodyR2Key!,
						contentSha256: previous.contentSha256!,
						contentBytes: previous.contentBytes!,
					}
				: await storeOutputRevisionBody(
						bucket,
						revision.organizationId,
						bytes,
						sheet && previous?.bodyR2Key
							? (sheetBlockManifest(
									(
										await readOutputRevisionStorage(
											{ ...previous, content: "" },
											bucket,
										)
									).content,
								) ?? undefined)
							: undefined,
					),
	};
}
