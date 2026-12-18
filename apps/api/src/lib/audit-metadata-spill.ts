/**
 * Large audit metadata goes to R2, not D1. An audit row's metadata is usually
 * a few hundred bytes of identifiers; a tool result or argument echo can be
 * tens of kilobytes. Above `AUDIT_METADATA_INLINE_BYTES` the full metadata
 * is written to the private tedi bucket under `audit-bodies/v1/` and the row
 * keeps a bounded selection of short scalars for analytics and search, plus
 * an `_auditBody` pointer. Its `bodyKeys` list is a best-effort preview.
 *
 * Without a bucket the metadata is stored as given, exactly as before.
 */

import { safeExceptionTopology } from "./safe-log-metadata";
import { fencedOrganizationBucket } from "../services/organization-storage-write";
import type { JsonValue } from "@tedix/api-contract/schemas/common";

export const AUDIT_METADATA_INLINE_BYTES = 4 * 1024;
const AUDIT_BODY_PREFIX = "audit-bodies/v1/";
const AUDIT_BODY_FIELD = "_auditBody";

const utf8 = new TextEncoder();

export interface SplitAuditMetadata {
	/** What the audit row stores. */
	inline: Record<string, JsonValue>;
	/** The full metadata to store in R2, or null when it fits inline. */
	body: string | null;
}

export function auditBodyKey(organizationId: string, auditId: string): string {
	return `${AUDIT_BODY_PREFIX}${organizationId}/${auditId}.json`;
}

/**
 * When the metadata exceeds `maxBytes`, reserve space for the pointer first,
 * then spend the remaining bytes on short scalars and a preview of omitted keys.
 */
export function splitAuditMetadata(
	metadata: Record<string, JsonValue>,
	bodyKey: string,
	maxBytes = AUDIT_METADATA_INLINE_BYTES,
): SplitAuditMetadata {
	const serialized = JSON.stringify(metadata);
	const bytes = utf8.encode(serialized).byteLength;
	if (bytes <= maxBytes) return { inline: metadata, body: null };
	const bodyKeys: string[] = [];
	const pointer = { bodyKey, bodyBytes: bytes, bodyKeys };
	const inline = new Map<string, JsonValue>([[AUDIT_BODY_FIELD, pointer]]);
	let remaining =
		maxBytes -
		utf8.encode(JSON.stringify({ [AUDIT_BODY_FIELD]: pointer })).byteLength;
	const entries = Object.entries(metadata);
	for (const [key, value] of entries) {
		const scalar =
			value === null ||
			typeof value === "number" ||
			typeof value === "boolean" ||
			(typeof value === "string" && value.length <= 256);
		// A caller field named _auditBody is preserved in the full body.
		if (!scalar || key === AUDIT_BODY_FIELD) continue;
		const fieldBytes = utf8.encode(
			`,${JSON.stringify(key)}:${JSON.stringify(value)}`,
		).byteLength;
		if (fieldBytes > remaining) continue;
		inline.set(key, value);
		remaining -= fieldBytes;
	}

	for (const [key] of entries) {
		if (key !== AUDIT_BODY_FIELD && inline.has(key)) continue;
		const keyBytes =
			utf8.encode(JSON.stringify(key)).byteLength + (bodyKeys.length ? 1 : 0);
		if (keyBytes > remaining) continue;
		bodyKeys.push(key);
		remaining -= keyBytes;
	}
	return { inline: Object.fromEntries(inline), body: serialized };
}

/**
 * Store oversized metadata in the bucket and return what the row keeps. The
 * body is written before the row, so a pointer never dangles; a failed write
 * leaves the metadata inline rather than losing it.
 */
export async function spillAuditMetadata(
	metadata: Record<string, JsonValue>,
	input: { bucket?: R2Bucket; organizationId: string; auditId: string },
): Promise<Record<string, JsonValue>> {
	if (!input.bucket) return metadata;
	input.bucket = fencedOrganizationBucket(input.bucket, input.organizationId);
	const key = auditBodyKey(input.organizationId, input.auditId);
	const split = splitAuditMetadata(metadata, key);
	if (split.body === null) return metadata;
	try {
		await input.bucket.put(key, split.body, {
			httpMetadata: { contentType: "application/json" },
			customMetadata: {
				organizationId: input.organizationId,
				auditId: input.auditId,
			},
		});
	} catch (error) {
		console.warn(
			JSON.stringify({
				signal: "audit.metadata.spill_failed",
				auditId: input.auditId,
				exception: safeExceptionTopology(error),
			}),
		);
		return metadata;
	}
	return split.inline;
}
