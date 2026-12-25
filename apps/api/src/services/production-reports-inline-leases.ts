import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	readInlineLeases,
	swapLeaseBodies,
	type InlineLease,
} from "@tedix/db/queries/workstation-lease-migration";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { ProductionReportRunInput } from "./production-reports-types";
import { productionWriteGrant } from "./production-reports-write-grants";

interface LeaseRuntime {
	leaseRevisionBackup(
		orgId: string,
		ids: string[],
	): Promise<{ lease_id: string; revision: string; payload: string }[]>;
	copyInlineLeaseBodies(
		orgId: string,
		rows: (InlineLease["body"] & { leaseId: string })[],
	): Promise<{ leaseId: string; revision: string }[]>;
}

function runtime(input: ProductionReportRunInput) {
	return (input.context.env as unknown as { WORKSPACE_RUNTIME: LeaseRuntime })
		.WORKSPACE_RUNTIME;
}

function* batches(rows: InlineLease[]) {
	for (const [orgId, group] of Map.groupBy(rows, (row) => row.orgId))
		for (let i = 0; i < group.length; i += 100)
			yield { orgId, leases: group.slice(i, i + 100) };
}

function checkTime(input: ProductionReportRunInput) {
	if (Date.now() >= input.deadline) throw new Error("Lease report timed out");
}

async function inventory(input: ProductionReportRunInput) {
	const source = await readInlineLeases(input.context.db);
	const destination = [];
	for (const { orgId, leases } of batches(source)) {
		checkTime(input);
		const ids = leases.map((row) => row.leaseId);
		const revisions = await runtime(input).leaseRevisionBackup(orgId, ids);
		destination.push({ orgId, ids, revisions });
	}
	return { source, destination };
}

const backupKey = (digest: string) =>
	`private/inline-lease-backups/v1/${digest}.json`;

async function checkBackup(bucket: R2Bucket, digest: string) {
	const object = await bucket.get(backupKey(digest));
	if (!object || (await sha256Hex(await object.text())) !== digest)
		throw new Error("Lease backup unavailable or failed verification");
}

async function saveBackup(bucket: R2Bucket, value: unknown) {
	const text = stableStringify(value);
	const digest = await sha256Hex(text);
	await bucket.put(backupKey(digest), text, {
		onlyIf: { etagDoesNotMatch: "*" },
	});
	await checkBackup(bucket, digest);
	return digest;
}

export async function backupInlineLeases(input: ProductionReportRunInput) {
	const { source, destination } = await inventory(input);
	const bucket = input.context.env.TEDI_R2_BUCKET;
	const rows = [
		{
			count: source.length,
			source: await saveBackup(bucket, source),
			destination: await saveBackup(bucket, destination),
		},
	];
	return { rows, complete: true, nextCursor: null, store: "postgres" };
}

export async function migrateInlineLeases(input: ProductionReportRunInput) {
	const grant = productionWriteGrant(
		"migrate_inline_leases",
		input.context.env,
	)?.leases;
	if (!grant) throw new Error("Missing approved count and backup digests");
	const bucket = input.context.env.TEDI_R2_BUCKET;
	await Promise.all([
		checkBackup(bucket, grant.source),
		checkBackup(bucket, grant.destination),
	]);
	const { source, destination } = await inventory(input);
	if (
		source.length !== grant.count ||
		(await sha256Hex(stableStringify(source))) !== grant.source ||
		(await sha256Hex(stableStringify(destination))) !== grant.destination
	)
		throw new Error("Lease inventory differs from approved backup");
	const verified = [];
	for (const { orgId, leases } of batches(source)) {
		checkTime(input);
		const copies = await runtime(input).copyInlineLeaseBodies(
			orgId,
			leases.map(({ leaseId, body }) => ({ leaseId, ...body })),
		);
		if (copies.length !== leases.length)
			throw new Error("Incomplete lease copy");
		for (const [i, lease] of leases.entries()) {
			const copy = copies[i];
			if (copy?.leaseId !== lease.leaseId || !copy.revision)
				throw new Error("Wrong lease copy");
			verified.push({ ...lease, revision: copy.revision });
		}
	}
	// Keep the before-images and the exact published revisions together for rollback.
	const restore = await saveBackup(bucket, verified);
	checkTime(input);
	await swapLeaseBodies(input.context.db, verified, "publish");
	return {
		rows: [{ copied: verified.length, restore }],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}
