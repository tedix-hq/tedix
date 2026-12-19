import type {
	MoveTraceBundleBodiesInput,
	MoveTraceBundleBodiesOutput,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import {
	listOrganizationOsGadgetCodeBlobs,
	osGadgetCodeSha256,
} from "@tedix/db/queries/os-workspaces/gadget-code";
import {
	getOsGadgetCode,
	getOsGadgetCodeHash,
} from "@tedix/db/queries/os-workspaces/gadget-revisions";
import type { DbQueryClient } from "@tedix/db/query-client";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";
import { chainDigest, DEFAULT_MOVE_PAGE } from "./trace-bundle-archive";

/**
 * App code blobs are keyed by the sha256 of their files text, so the core row
 * (organization, sha256) already names its R2 copy and needs no index. The
 * blob row stays in the same core batch as its os_gadget_code and
 * os_gadget_revisions rows; R2 holds a copy that is used only after it is
 * verified against that hash.
 */
export function gadgetCodeArchivePrefix(organizationId: string) {
	return `os-gadget-code-blobs/v1/${encodeURIComponent(organizationId)}/`;
}

function archiveKey(organizationId: string, sha256: string) {
	return `${gadgetCodeArchivePrefix(organizationId)}${sha256}.json`;
}

/**
 * The organization named in `GADGET_CODE_R2_PILOT` reads app code from its
 * verified R2 copy; every other organization reads core. Removing the
 * variable is the rollback.
 */
export function gadgetCodeBodyPlane(
	env: object,
	organizationId: string,
): "shared" | "r2" {
	const pilot = (env as { GADGET_CODE_R2_PILOT?: string }).GADGET_CODE_R2_PILOT;
	return pilot === organizationId ? "r2" : "shared";
}

async function verifiedCopy(
	bucket: R2Bucket,
	organizationId: string,
	sha256: string,
): Promise<string | "missing" | "mismatched"> {
	const object = await bucket.get(archiveKey(organizationId, sha256));
	if (!object) return "missing";
	const files = await object.text();
	return (await osGadgetCodeSha256(files)) === sha256 ? files : "mismatched";
}

async function putCopy(
	bucket: R2Bucket,
	organizationId: string,
	sha256: string,
	files: string,
) {
	if ((await osGadgetCodeSha256(files)) !== sha256)
		throw new Error("App code blob does not match its hash");
	const copy = await organizationStorageWrite(organizationId, "r2", () =>
		bucket.put(archiveKey(organizationId, sha256), files, {
			onlyIf: { etagDoesNotMatch: "*" },
			httpMetadata: { contentType: "application/json" },
		}),
	);
	return copy !== null;
}

/**
 * One revision's code. The pilot organization reads the verified R2 copy and,
 * when there is none yet, reads core and copies it to R2 for the next read.
 */
export async function readOsGadgetCode(
	db: DbQueryClient,
	bucket: R2Bucket,
	env: object,
	scope: { organizationId: string; revisionId: string },
) {
	if (gadgetCodeBodyPlane(env, scope.organizationId) === "r2") {
		const hash = await getOsGadgetCodeHash(db, scope);
		if (!hash) return undefined;
		if (hash.filesSha256) {
			const files = await verifiedCopy(
				bucket,
				scope.organizationId,
				hash.filesSha256,
			);
			if (files === "mismatched") {
				console.warn(
					JSON.stringify({
						event: "gadget_code_archive_mismatched",
						revisionId: scope.revisionId,
						sha256: hash.filesSha256,
					}),
				);
			} else if (files !== "missing") {
				return {
					...hash,
					...scope,
					files,
					filesSha256: hash.filesSha256,
				};
			}
		}
	}
	const row = await getOsGadgetCode(db, scope);
	if (
		row?.filesSha256 &&
		gadgetCodeBodyPlane(env, scope.organizationId) === "r2"
	) {
		await putCopy(
			bucket,
			scope.organizationId,
			row.filesSha256,
			row.files,
		).catch((error: unknown) =>
			console.warn(
				JSON.stringify({
					event: "gadget_code_archive_after_read_failed",
					revisionId: scope.revisionId,
					exception: safeExceptionTopology(error),
				}),
			),
		);
	}
	return row;
}

/** One page of a staged move of an organization's app code blobs to R2. */
export async function moveGadgetCodeBlobs(
	db: DbQueryClient,
	bucket: R2Bucket,
	env: object,
	input: MoveTraceBundleBodiesInput,
): Promise<MoveTraceBundleBodiesOutput> {
	const { organizationId, action } = input;
	const plane = gadgetCodeBodyPlane(env, organizationId);
	if (action === "archive" && plane !== "r2") {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"Only the GADGET_CODE_R2_PILOT organization can archive",
		);
	}
	if (action === "restore") {
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"App code blobs have no R2 index; remove GADGET_CODE_R2_PILOT so reads use core",
		);
	}
	const limit = input.limit ?? DEFAULT_MOVE_PAGE;
	const rows = await listOrganizationOsGadgetCodeBlobs(db, {
		organizationId,
		afterSha256: input.afterId,
		limit,
	});
	const result: MoveTraceBundleBodiesOutput = {
		organizationId,
		table: "os_gadget_code_blobs",
		action,
		plane,
		rows: rows.length,
		changed: 0,
		matched: 0,
		unindexed: 0,
		mismatched: [],
		missing: [],
		conflicts: [],
		nextAfterId: rows.length === limit ? (rows.at(-1)?.sha256 ?? null) : null,
	};
	const sharedLines: string[] = [];
	const r2Lines: string[] = [];
	for (const row of rows) {
		const sharedSha = await osGadgetCodeSha256(row.files);
		if (sharedSha !== row.sha256) {
			// The core row itself does not match its key; never copy it.
			result.conflicts.push(row.sha256);
			sharedLines.push(`${row.sha256} ${sharedSha}\n`);
			r2Lines.push(`${row.sha256} -\n`);
			continue;
		}
		sharedLines.push(`${row.sha256} ${sharedSha}\n`);
		let copy = await verifiedCopy(bucket, organizationId, row.sha256);
		if (action === "archive" && copy === "missing") {
			const written = await putCopy(
				bucket,
				organizationId,
				row.sha256,
				row.files,
			);
			copy = await verifiedCopy(bucket, organizationId, row.sha256);
			if (written && copy !== "missing" && copy !== "mismatched")
				result.changed++;
		}
		if (copy === "missing") {
			result.unindexed++;
			r2Lines.push(`${row.sha256} -\n`);
		} else if (copy === "mismatched") {
			result.mismatched.push(row.sha256);
			r2Lines.push(`${row.sha256} -\n`);
		} else {
			result.matched++;
			r2Lines.push(`${row.sha256} ${row.sha256}\n`);
		}
	}
	if (action === "parity") {
		result.sharedDigest = await chainDigest(input.sharedDigest, sharedLines);
		result.r2Digest = await chainDigest(input.r2Digest, r2Lines);
	}
	return result;
}
