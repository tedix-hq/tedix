import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	getEvalResultForArchive,
	publishEvalResultArchive,
} from "@tedix/db/queries/harness-version/eval-archive";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { HarnessEvalResultRow } from "@tedix/db/schema/harness-evaluations";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";

type HarnessEvalResultBody = Pick<HarnessEvalResultRow, "gates" | "metadata">;
const MAX_BODY_BYTES = 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;

export function harnessEvalResultArchivePrefix(organizationId: string) {
	return `harness-eval-results/v1/${encodeURIComponent(organizationId)}/`;
}

export function tediHarnessEvalResultArchivePrefix(
	organizationId: string,
	tediId: string,
) {
	return `${harnessEvalResultArchivePrefix(organizationId)}${encodeURIComponent(tediId)}/`;
}

async function verifyBody(object: R2ObjectBody, sha256: string, size: number) {
	if (object.size !== size || size > MAX_BODY_BYTES) {
		throw new Error("Harness eval result archive length mismatch");
	}
	const bytes = await object.arrayBuffer();
	if (bytes.byteLength !== size || (await sha256Hex(bytes)) !== sha256) {
		throw new Error("Harness eval result archive digest mismatch");
	}
	return bytes;
}

export async function archiveHarnessEvalResultBody(
	db: DbQueryClient,
	bucket: R2Bucket,
	scope: Parameters<typeof getEvalResultForArchive>[1],
) {
	const { organizationId, tediId, resultId } = scope;
	const snapshot = await getEvalResultForArchive(db, scope);
	if (!snapshot) {
		throw createError(ErrorCodes.NOT_FOUND, "Harness eval result not found");
	}

	const body = new TextEncoder().encode(
		stableStringify({
			resultId,
			tediId,
			harnessVersionId: snapshot.harnessVersionId,
			gates: snapshot.gates === null ? {} : JSON.parse(snapshot.gates),
			metadata:
				snapshot.metadata === null ? null : JSON.parse(snapshot.metadata),
		}),
	);
	const bytes = body.byteLength;
	if (bytes > MAX_BODY_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Harness eval result body exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const key = `${tediHarnessEvalResultArchivePrefix(organizationId, tediId)}${sha256}.json`;

	await organizationStorageWrite(organizationId, "r2", async () => {
		let object = await bucket.get(key);
		if (!object) {
			await bucket.put(key, body, {
				onlyIf: { etagDoesNotMatch: "*" },
				httpMetadata: { contentType: "application/json" },
			});
			object = await bucket.get(key);
		}
		if (!object) {
			throw new Error("Harness eval result archive object is missing");
		}
		await verifyBody(object, sha256, bytes);
		if (
			!(await publishEvalResultArchive(db, scope, snapshot, {
				archiveBodySha256: sha256,
				archiveBodyBytes: bytes,
			}))
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Harness eval result changed during archive",
			);
		}
	});

	return { resultId, sha256, bytes };
}

export async function readHarnessEvalResultBody(
	bucket: R2Bucket,
	row: HarnessEvalResultRow,
): Promise<HarnessEvalResultBody> {
	const { archiveBodySha256, archiveBodyBytes, orgId } = row;
	if (archiveBodySha256 === null && archiveBodyBytes === null) {
		return { gates: row.gates ?? {}, metadata: row.metadata };
	}
	if (
		!orgId ||
		!archiveBodySha256 ||
		!digestPattern.test(archiveBodySha256) ||
		!archiveBodyBytes
	) {
		throw new Error("Invalid harness eval result archive index");
	}
	const key = `${tediHarnessEvalResultArchivePrefix(orgId, row.tediId)}${archiveBodySha256}.json`;
	const object = await bucket.get(key);
	if (!object) {
		throw new Error("Harness eval result archive object is missing");
	}
	const bytes = await verifyBody(object, archiveBodySha256, archiveBodyBytes);
	const body: HarnessEvalResultBody & {
		resultId: string;
		tediId: string;
		harnessVersionId: string;
	} = JSON.parse(
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
	);
	if (
		body.resultId !== row.id ||
		body.tediId !== row.tediId ||
		body.harnessVersionId !== row.harnessVersionId
	) {
		throw new Error("Harness eval result archive identity mismatch");
	}
	return { gates: body.gates ?? {}, metadata: body.metadata };
}
