import type {
	TenantBehavioralEvalExecutionReceipt,
	TenantBehavioralEvalRunManifest,
} from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { DbClient } from "@tedix/db/client";
import {
	getTenantBehavioralEvalRunFamilyForArchive,
	publishTenantBehavioralEvalRunArchive,
} from "@tedix/db/queries/tenant-behavioral-evals/archive";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationStorageWrite } from "./organization-storage-write";

const MAX_BODY_BYTES = 1024 * 1024;
const digestPattern = /^[a-f0-9]{64}$/;
type Receipt = TenantBehavioralEvalExecutionReceipt | null;

interface RunFamilyBody {
	runId: string;
	organizationId: string;
	tediId: string;
	definitionId: string;
	revisionId: string;
	manifestDigest: string | null;
	manifest: TenantBehavioralEvalRunManifest | null;
	caseRuns: { id: string; executionReceipt: Receipt }[];
	caseAttempts: { id: string; executionReceipt: Receipt }[];
	assertionResults: { id: string; detail: string }[];
}

interface ArchivedRun {
	id: string;
	organizationId: string;
	tediId: string;
	definitionId: string;
	revisionId: string;
	manifest: TenantBehavioralEvalRunManifest | null;
	manifestDigest: string | null;
	archiveBodySha256: string | null;
	archiveBodyBytes: number | null;
}

export function tenantBehavioralEvalRunArchivePrefix(organizationId: string) {
	return `tenant-behavioral-eval-runs/v1/${encodeURIComponent(organizationId)}/`;
}

export function tediTenantBehavioralEvalRunArchivePrefix(
	organizationId: string,
	tediId: string,
) {
	return `${tenantBehavioralEvalRunArchivePrefix(organizationId)}${encodeURIComponent(tediId)}/`;
}

function archiveKey(run: ArchivedRun, sha256: string) {
	return `${tediTenantBehavioralEvalRunArchivePrefix(run.organizationId, run.tediId)}${sha256}.json`;
}

async function verifyBody(object: R2ObjectBody, sha256: string, size: number) {
	if (object.size !== size || size > MAX_BODY_BYTES) {
		throw new Error("Tenant behavioral eval archive length mismatch");
	}
	const bytes = await object.arrayBuffer();
	if (bytes.byteLength !== size || (await sha256Hex(bytes)) !== sha256) {
		throw new Error("Tenant behavioral eval archive digest mismatch");
	}
	return bytes;
}

export async function archiveTenantBehavioralEvalRunBody(
	db: DbClient,
	bucket: R2Bucket,
	scope: { organizationId: string; runId: string },
) {
	const family = await getTenantBehavioralEvalRunFamilyForArchive(db, scope);
	if (!family) {
		throw createError(ErrorCodes.NOT_FOUND, "Evaluation run not found");
	}
	const { run } = family;
	if (
		run.status !== "completed" ||
		run.passed === null ||
		run.leaseToken !== null ||
		family.caseRuns.some(
			(row) =>
				!row.drained ||
				row.disposition === null ||
				(row.status !== "completed" && row.status !== "failed"),
		)
	) {
		throw createError(
			ErrorCodes.CONFLICT,
			"Only a completed evaluation run can be archived",
		);
	}

	const body = new TextEncoder().encode(
		stableStringify({
			runId: run.id,
			organizationId: run.organizationId,
			tediId: run.tediId,
			definitionId: run.definitionId,
			revisionId: run.revisionId,
			manifestDigest: run.manifestDigest,
			manifest: run.manifest,
			caseRuns: family.caseRuns.map(({ id, executionReceipt }) => ({
				id,
				executionReceipt,
			})),
			caseAttempts: family.caseAttempts,
			assertionResults: family.assertionResults,
		} satisfies RunFamilyBody),
	);
	const bytes = body.byteLength;
	if (bytes > MAX_BODY_BYTES) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Evaluation run body exceeds the archive limit",
		);
	}
	const sha256 = await sha256Hex(body);
	const key = archiveKey(
		{ ...run, archiveBodySha256: null, archiveBodyBytes: null },
		sha256,
	);

	await organizationStorageWrite(scope.organizationId, "r2", async () => {
		let object = await bucket.get(key);
		if (!object) {
			await bucket.put(key, body, {
				onlyIf: { etagDoesNotMatch: "*" },
				httpMetadata: { contentType: "application/json" },
			});
			object = await bucket.get(key);
		}
		if (!object) {
			throw new Error("Tenant behavioral eval archive object is missing");
		}
		await verifyBody(object, sha256, bytes);
		if (
			!(await publishTenantBehavioralEvalRunArchive(db, scope, run, {
				archiveBodySha256: sha256,
				archiveBodyBytes: bytes,
			}))
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Evaluation run changed during archive",
			);
		}
	});

	return { runId: run.id, sha256, bytes };
}

async function readRunFamilyBody(
	bucket: R2Bucket,
	run: ArchivedRun,
): Promise<RunFamilyBody> {
	const { archiveBodySha256, archiveBodyBytes } = run;
	if (
		!archiveBodySha256 ||
		!digestPattern.test(archiveBodySha256) ||
		!archiveBodyBytes
	) {
		throw new Error("Invalid tenant behavioral eval archive index");
	}
	const object = await bucket.get(archiveKey(run, archiveBodySha256));
	if (!object) {
		throw new Error("Tenant behavioral eval archive object is missing");
	}
	const bytes = await verifyBody(object, archiveBodySha256, archiveBodyBytes);
	const body: RunFamilyBody = JSON.parse(
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
	);
	if (
		body.runId !== run.id ||
		body.organizationId !== run.organizationId ||
		body.tediId !== run.tediId ||
		body.definitionId !== run.definitionId ||
		body.revisionId !== run.revisionId ||
		body.manifestDigest !== run.manifestDigest
	) {
		throw new Error("Tenant behavioral eval archive identity mismatch");
	}
	return body;
}

function overlayById<Row extends { id: string }, Field extends string, V>(
	rows: readonly Row[],
	archived: readonly ({ id: string } & Record<Field, V>)[],
	field: Field,
) {
	if (
		archived.length !== rows.length ||
		archived.some((value) => !rows.some((row) => row.id === value.id))
	) {
		throw new Error("Tenant behavioral eval archive linkage mismatch");
	}
	const values = new Map(archived.map((value) => [value.id, value[field]]));
	return rows.map((row) => ({ ...row, [field]: values.get(row.id) }) as Row);
}

/** Resolve an archived run's manifest from its verified R2 body. */
export async function resolveTenantBehavioralEvalRun<Run extends ArchivedRun>(
	bucket: R2Bucket,
	run: Run,
): Promise<Run> {
	if (run.archiveBodySha256 === null && run.archiveBodyBytes === null) {
		return run;
	}
	return { ...run, manifest: (await readRunFamilyBody(bucket, run)).manifest };
}

/** Resolve an archived run family; linkage columns always stay from the database. */
export async function resolveTenantBehavioralEvalRunDetail<
	Detail extends {
		run: ArchivedRun;
		caseRuns: { id: string; executionReceipt: Receipt }[];
		caseAttempts: { id: string; executionReceipt: Receipt }[];
		assertionResults: { id: string; detail: string }[];
	},
>(bucket: R2Bucket, detail: Detail): Promise<Detail> {
	const { run } = detail;
	if (run.archiveBodySha256 === null && run.archiveBodyBytes === null) {
		return detail;
	}
	const body = await readRunFamilyBody(bucket, run);
	return {
		...detail,
		run: { ...run, manifest: body.manifest },
		caseRuns: overlayById(detail.caseRuns, body.caseRuns, "executionReceipt"),
		caseAttempts: overlayById(
			detail.caseAttempts,
			body.caseAttempts,
			"executionReceipt",
		),
		assertionResults: overlayById(
			detail.assertionResults,
			body.assertionResults,
			"detail",
		),
	};
}
