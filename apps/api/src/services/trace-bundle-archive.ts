import { ORPCError } from "@orpc/server";
import type {
	MoveTraceBundleBodiesInput,
	MoveTraceBundleBodiesOutput,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	clearTraceBundleArchive,
	getTraceBundleForArchive,
	listOrganizationTraceBundleBodies,
	publishTraceBundleArchive,
} from "@tedix/db/queries/harness-version/trace-bundle-archive";
import type { TraceBundleBodyPlane } from "@tedix/db/queries/harness-version/trace-bundles";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { TraceBundleRow } from "@tedix/db/schema/harness-trace-bundles";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";

type TraceBundleBody = Pick<TraceBundleRow, "summary" | "metadata">;
type ArchiveSnapshot = NonNullable<
	Awaited<ReturnType<typeof getTraceBundleForArchive>>
>;
export const MAX_BODY_BYTES = 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;

/**
 * The organization named in `TRACE_BUNDLE_R2_PILOT` reads and writes its
 * trace bundle and subject trace bundle bodies through R2; every other
 * organization reads the core columns. Removing the variable is the rollback.
 */
export function traceBundleBodyPlane(
	env: object,
	organizationId: string | null | undefined,
): TraceBundleBodyPlane {
	const pilot = (env as { TRACE_BUNDLE_R2_PILOT?: string })
		.TRACE_BUNDLE_R2_PILOT;
	return organizationId && pilot === organizationId ? "r2" : "shared";
}

export function traceBundleArchivePrefix(organizationId: string) {
	return `trace-bundle-bodies/v1/${encodeURIComponent(organizationId)}/`;
}

export function tediTraceBundleArchivePrefix(
	organizationId: string,
	tediId: string,
) {
	return `${traceBundleArchivePrefix(organizationId)}${encodeURIComponent(tediId)}/`;
}

function archiveKey(organizationId: string, tediId: string, sha256: string) {
	return `${tediTraceBundleArchivePrefix(organizationId, tediId)}${sha256}.json`;
}

function archiveBody(
	bundleId: string,
	tediId: string,
	snapshot: Pick<ArchiveSnapshot, "summary" | "metadata">,
) {
	let metadata: unknown;
	try {
		metadata =
			snapshot.metadata === null ? null : JSON.parse(snapshot.metadata);
	} catch {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Trace bundle metadata is not valid JSON",
		);
	}
	return new TextEncoder().encode(
		stableStringify({
			bundleId,
			tediId,
			summary: snapshot.summary,
			metadata,
		}),
	);
}

export async function verifyBody(
	object: R2ObjectBody,
	sha256: string,
	size: number,
) {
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

	const body = archiveBody(bundleId, tediId, snapshot);
	const bytes = body.byteLength;
	if (bytes > MAX_BODY_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Trace bundle body exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const key = archiveKey(organizationId, tediId, sha256);

	// R2 first, then the core index row, so an index never names a missing copy.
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
	plane: TraceBundleBodyPlane,
): Promise<TraceBundleBody> {
	const { archiveBodySha256, archiveBodyBytes, orgId } = row;
	if (plane === "shared") return row;
	if (archiveBodySha256 === null && archiveBodyBytes === null) return row;
	if (
		!orgId ||
		!archiveBodySha256 ||
		!digestPattern.test(archiveBodySha256) ||
		!archiveBodyBytes
	) {
		throw new Error("Invalid trace bundle archive index");
	}
	const object = await bucket.get(
		archiveKey(orgId, row.tediId, archiveBodySha256),
	);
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

/** Archive a pilot organization's terminal bundle after it is written; core stays authoritative on failure. */
export async function archiveTraceBundleAfterWrite(
	db: DbQueryClient,
	bucket: R2Bucket,
	env: object,
	bundle: {
		id: string;
		tediId: string;
		orgId?: string | null;
		outcome?: string | null;
	},
) {
	if (!bundle.orgId || traceBundleBodyPlane(env, bundle.orgId) !== "r2") return;
	if (!bundle.outcome || bundle.outcome === "unknown") return;
	try {
		await archiveTraceBundleBody(db, bucket, {
			organizationId: bundle.orgId,
			tediId: bundle.tediId,
			bundleId: bundle.id,
		});
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "trace_bundle_archive_after_write_failed",
				bundleId: bundle.id,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}
}

export const DEFAULT_MOVE_PAGE = 50;

export async function chainDigest(
	previous: string | undefined,
	lines: string[],
) {
	if (lines.length === 0) return previous ?? (await sha256Hex(""));
	return sha256Hex(`${previous ?? ""}${lines.join("")}`);
}

/**
 * One page of a staged move. Archive and restore change only the R2 copy and
 * its index; the core summary and metadata are never cleared here.
 */
export async function moveTraceBundleBodies(
	db: DbQueryClient,
	bucket: R2Bucket,
	env: object,
	input: MoveTraceBundleBodiesInput,
): Promise<MoveTraceBundleBodiesOutput> {
	const { organizationId, action } = input;
	const plane = traceBundleBodyPlane(env, organizationId);
	if (action === "archive" && plane !== "r2") {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"Only the TRACE_BUNDLE_R2_PILOT organization can archive",
		);
	}
	const limit = input.limit ?? DEFAULT_MOVE_PAGE;
	const rows = await listOrganizationTraceBundleBodies(db, {
		organizationId,
		filter:
			action === "archive"
				? "terminal_unindexed"
				: action === "restore"
					? "indexed"
					: "all",
		afterId: input.afterId,
		limit,
	});
	const result: MoveTraceBundleBodiesOutput = {
		organizationId,
		table: "trace_bundles",
		action,
		plane,
		rows: rows.length,
		changed: 0,
		matched: 0,
		unindexed: 0,
		mismatched: [],
		missing: [],
		conflicts: [],
		nextAfterId: rows.length === limit ? (rows.at(-1)?.id ?? null) : null,
	};

	if (action === "archive") {
		for (const row of rows) {
			try {
				await archiveTraceBundleBody(db, bucket, {
					organizationId,
					tediId: row.tediId,
					bundleId: row.id,
				});
				result.changed++;
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === ErrorCodes.CONFLICT ||
						error.code === ErrorCodes.BAD_REQUEST)
				) {
					result.conflicts.push(row.id);
					continue;
				}
				throw error;
			}
		}
		return result;
	}

	if (action === "restore") {
		for (const row of rows) {
			if (!row.archiveBodySha256) continue;
			const scope = { organizationId, tediId: row.tediId, bundleId: row.id };
			if (await clearTraceBundleArchive(db, scope, row.archiveBodySha256)) {
				result.changed++;
			} else {
				result.conflicts.push(row.id);
			}
		}
		return result;
	}

	const sharedLines: string[] = [];
	const r2Lines: string[] = [];
	for (const row of rows) {
		let body: Uint8Array<ArrayBuffer>;
		try {
			body = archiveBody(row.id, row.tediId, row);
		} catch (error) {
			if (!(
				error instanceof ORPCError && error.code === ErrorCodes.BAD_REQUEST
			)) {
				throw error;
			}
			result.mismatched.push(row.id);
			sharedLines.push(`${row.id} -\n`);
			r2Lines.push(`${row.id} -\n`);
			continue;
		}
		const sharedSha = await sha256Hex(body);
		sharedLines.push(`${row.id} ${sharedSha}\n`);
		if (!row.archiveBodySha256 || !row.archiveBodyBytes) {
			result.unindexed++;
			r2Lines.push(`${row.id} -\n`);
			continue;
		}
		const object = await bucket.get(
			archiveKey(organizationId, row.tediId, row.archiveBodySha256),
		);
		if (!object) {
			result.missing.push(row.id);
			r2Lines.push(`${row.id} -\n`);
			continue;
		}
		try {
			await verifyBody(object, row.archiveBodySha256, row.archiveBodyBytes);
		} catch {
			result.mismatched.push(row.id);
			r2Lines.push(`${row.id} -\n`);
			continue;
		}
		r2Lines.push(`${row.id} ${row.archiveBodySha256}\n`);
		if (row.archiveBodySha256 === sharedSha) result.matched++;
		else result.mismatched.push(row.id);
	}
	result.sharedDigest = await chainDigest(input.sharedDigest, sharedLines);
	result.r2Digest = await chainDigest(input.r2Digest, r2Lines);
	return result;
}
