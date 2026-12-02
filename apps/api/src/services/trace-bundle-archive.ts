import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	getTraceBundleForArchive,
	publishTraceBundleArchive,
} from "@tedix/db/queries/harness-version/trace-bundles";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { TraceBundleRow } from "@tedix/db/schema/harness-versions";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";

type TraceBundleBody = Pick<TraceBundleRow, "summary" | "metadata">;
const MAX_BODY_BYTES = 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;

export function traceBundleArchivePrefix(organizationId: string) {
	return `trace-bundle-bodies/v1/${encodeURIComponent(organizationId)}/`;
}

export function tediTraceBundleArchivePrefix(
	organizationId: string,
	tediId: string,
) {
	return `${traceBundleArchivePrefix(organizationId)}${encodeURIComponent(tediId)}/`;
}

async function verifyBody(object: R2ObjectBody, sha256: string, size: number) {
	if (object.size !== size || size > MAX_BODY_BYTES) {
		throw new Error("Trace bundle archive length mismatch");
	}
	const bytes = await object.arrayBuffer();
	if (bytes.byteLength !== size || (await sha256Hex(bytes)) !== sha256) {
		throw new Error("Trace bundle archive digest mismatch");
	}
	return bytes;
}

export async function archiveTraceBundleBody(
	db: DbQueryClient,
	bucket: R2Bucket,
	scope: Parameters<typeof getTraceBundleForArchive>[1],
) {
	const { organizationId, tediId, bundleId } = scope;
	const snapshot = await getTraceBundleForArchive(db, scope);
	if (!snapshot) {
		throw createError(ErrorCodes.NOT_FOUND, "Trace bundle not found");
	}
	if (!snapshot.outcome || snapshot.outcome === "unknown") {
		throw createError(ErrorCodes.CONFLICT, "Trace bundle outcome is unknown");
	}

	const body = new TextEncoder().encode(
		stableStringify({
			bundleId,
			tediId,
			summary: snapshot.summary,
			metadata:
				snapshot.metadata === null ? null : JSON.parse(snapshot.metadata),
		}),
	);
	const bytes = body.byteLength;
	if (bytes > MAX_BODY_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Trace bundle body exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const key = `${tediTraceBundleArchivePrefix(organizationId, tediId)}${sha256}.json`;

	await organizationStorageWrite(organizationId, "r2", async () => {
		let object = await bucket.get(key);
		if (!object) {
			await bucket.put(key, body, {
				onlyIf: { etagDoesNotMatch: "*" },
				httpMetadata: { contentType: "application/json" },
			});
			object = await bucket.get(key);
		}
		if (!object) throw new Error("Trace bundle archive object is missing");
		await verifyBody(object, sha256, bytes);
		if (
			!(await publishTraceBundleArchive(db, scope, snapshot, {
				archiveBodySha256: sha256,
				archiveBodyBytes: bytes,
			}))
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Trace bundle changed during archive",
			);
		}
	});

	return { bundleId, sha256, bytes };
}

export async function readTraceBundleBody(
	bucket: R2Bucket,
	row: TraceBundleRow,
): Promise<TraceBundleBody> {
	const { archiveBodySha256, archiveBodyBytes, orgId } = row;
	if (archiveBodySha256 === null && archiveBodyBytes === null) return row;
	if (
		!orgId ||
		!archiveBodySha256 ||
		!digestPattern.test(archiveBodySha256) ||
		!archiveBodyBytes
	) {
		throw new Error("Invalid trace bundle archive index");
	}
	const key = `${tediTraceBundleArchivePrefix(orgId, row.tediId)}${archiveBodySha256}.json`;
	const object = await bucket.get(key);
	if (!object) throw new Error("Trace bundle archive object is missing");
	const bytes = await verifyBody(object, archiveBodySha256, archiveBodyBytes);
	const body: TraceBundleBody & { bundleId: string; tediId: string } =
		JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
		);
	if (body.bundleId !== row.id || body.tediId !== row.tediId) {
		throw new Error("Trace bundle archive identity mismatch");
	}
	return { summary: body.summary, metadata: body.metadata };
}
