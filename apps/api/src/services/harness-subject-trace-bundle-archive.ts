import { ORPCError } from "@orpc/server";
import type {
	MoveTraceBundleBodiesInput,
	MoveTraceBundleBodiesOutput,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	clearHarnessSubjectTraceBundleArchive,
	getHarnessSubjectTraceBundleForArchive,
	listOrganizationHarnessSubjectTraceBundleBodies,
	publishHarnessSubjectTraceBundleArchive,
} from "@tedix/db/queries/harness-version/trace-bundle-archive";
import type { TraceBundleBodyPlane } from "@tedix/db/queries/harness-version/trace-bundles";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { HarnessSubjectTraceBundleRow } from "@tedix/db/schema/harness-trace-bundles";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";
import {
	chainDigest,
	DEFAULT_MOVE_PAGE,
	MAX_BODY_BYTES,
	traceBundleBodyPlane,
	verifyBody,
} from "./trace-bundle-archive";

type SubjectBody = Pick<HarnessSubjectTraceBundleRow, "summary" | "metadata">;
type BodySource = {
	subjectKind: string;
	subjectId: string;
	conversationId: string | null;
	summary: string | null;
	/** Core metadata as stored text. */
	metadata: string | null;
};
const digestPattern = /^[a-f0-9]{64}$/;

export function harnessSubjectTraceBundleArchivePrefix(organizationId: string) {
	return `harness-subject-trace-bundle-bodies/v1/${encodeURIComponent(organizationId)}/`;
}

/** Bodies of one conversation share a prefix, so purging it removes them. */
export function conversationHarnessSubjectTraceBundleArchivePrefix(
	organizationId: string,
	conversationId: string | null,
) {
	return `${harnessSubjectTraceBundleArchivePrefix(organizationId)}${encodeURIComponent(conversationId ?? "-")}/`;
}

function archiveKey(
	organizationId: string,
	conversationId: string | null,
	sha256: string,
) {
	return `${conversationHarnessSubjectTraceBundleArchivePrefix(organizationId, conversationId)}${sha256}.json`;
}

function archiveBody(bundleId: string, source: BodySource) {
	return new TextEncoder().encode(
		stableStringify({
			bundleId,
			subjectKind: source.subjectKind,
			subjectId: source.subjectId,
			summary: source.summary,
			metadata: source.metadata === null ? null : JSON.parse(source.metadata),
		}),
	);
}

export async function archiveHarnessSubjectTraceBundleBody(
	db: DbQueryClient,
	bucket: R2Bucket,
	scope: { organizationId: string; bundleId: string },
) {
	const { organizationId, bundleId } = scope;
	const snapshot = await getHarnessSubjectTraceBundleForArchive(db, scope);
	if (!snapshot) {
		throw createError(ErrorCodes.NOT_FOUND, "Trace bundle not found");
	}
	if (!snapshot.outcome || snapshot.outcome === "unknown") {
		throw createError(ErrorCodes.CONFLICT, "Trace bundle outcome is unknown");
	}
	const body = archiveBody(bundleId, snapshot);
	const bytes = body.byteLength;
	if (bytes > MAX_BODY_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Trace bundle body exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const key = archiveKey(organizationId, snapshot.conversationId, sha256);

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
			!(await publishHarnessSubjectTraceBundleArchive(db, scope, snapshot, {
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

/** Body of a row listed with `bodyPlane`; `shared` always returns the core columns. */
export async function readHarnessSubjectTraceBundleBody(
	bucket: R2Bucket,
	row: HarnessSubjectTraceBundleRow,
	plane: TraceBundleBodyPlane,
): Promise<SubjectBody> {
	const { archiveBodySha256, archiveBodyBytes, orgId } = row;
	if (plane === "shared") return row;
	if (archiveBodySha256 === null && archiveBodyBytes === null) return row;
	if (
		!orgId ||
		!archiveBodySha256 ||
		!digestPattern.test(archiveBodySha256) ||
		archiveBodyBytes === null
	) {
		throw new Error("Invalid trace bundle archive index");
	}
	const object = await bucket.get(
		archiveKey(orgId, row.conversationId, archiveBodySha256),
	);
	if (!object) throw new Error("Trace bundle archive object is missing");
	const bytes = await verifyBody(object, archiveBodySha256, archiveBodyBytes);
	const body: SubjectBody & { bundleId: string } = JSON.parse(
		new TextDecoder().decode(bytes),
	);
	if (body.bundleId !== row.id) {
		throw new Error("Trace bundle archive identity mismatch");
	}
	return { summary: body.summary, metadata: body.metadata };
}

/** Remove the R2 copies of purged conversations; core rows are already gone. */
export async function deleteConversationHarnessSubjectTraceBundleArchives(
	bucket: R2Bucket,
	organizationId: string,
	conversationIds: readonly string[],
) {
	for (const conversationId of conversationIds) {
		const prefix = conversationHarnessSubjectTraceBundleArchivePrefix(
			organizationId,
			conversationId,
		);
		let cursor: string | undefined;
		do {
			const page = await bucket.list({ prefix, cursor });
			if (page.objects.length > 0)
				await bucket.delete(page.objects.map((object) => object.key));
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
	}
}

/** One page of a staged move; the core summary and metadata are never cleared here. */
export async function moveHarnessSubjectTraceBundleBodies(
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
	const rows = await listOrganizationHarnessSubjectTraceBundleBodies(db, {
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
		table: "harness_subject_trace_bundles",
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
				await archiveHarnessSubjectTraceBundleBody(db, bucket, {
					organizationId,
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
			const scope = { organizationId, bundleId: row.id };
			if (
				await clearHarnessSubjectTraceBundleArchive(
					db,
					scope,
					row.archiveBodySha256,
				)
			) {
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
		const sharedSha = await sha256Hex(archiveBody(row.id, row));
		sharedLines.push(`${row.id} ${sharedSha}\n`);
		if (!row.archiveBodySha256 || !row.archiveBodyBytes) {
			result.unindexed++;
			r2Lines.push(`${row.id} -\n`);
			continue;
		}
		const object = await bucket.get(
			archiveKey(organizationId, row.conversationId, row.archiveBodySha256),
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
