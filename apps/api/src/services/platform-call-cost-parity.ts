import type {
	PlatformCallCostParityInput,
	PlatformCallCostParityOutput,
} from "@tedix/api-contract/schemas/platform-call-cost-parity";
import type { DbClient } from "@tedix/db/client";
import { readBillingProviderReconciliation } from "@tedix/db/queries/billing/provider-reconciliation";
import {
	d1RetentionEffectiveKeepDays,
	d1RetentionPolicyProblem,
	readCallCostRetentionPolicy,
} from "@tedix/db/queries/d1-retention";
import { D1_RETENTION_TABLES } from "@tedix/db/queries/d1-retention-tables";
import {
	D1_RETENTION_PLATFORM_ARCHIVE_OWNER,
	type D1RetentionRow,
	readPlatformCallCostLogsRow,
	readPlatformCallCostRetentionRow,
} from "@tedix/db/queries/d1-retention-rows";
import { platformCallCostCanBeCopied } from "@tedix/db/queries/d1-retention-guards";
import { verifyD1LogsCopy } from "@tedix/db/queries/d1-retention-copy";
import {
	getProviderSpendWindowTotals,
	readCallCostGatewayIdentity,
} from "@tedix/db/queries/tedi-usage";
import type { DbQueryClient } from "@tedix/db/query-client";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { D1_ARCHIVE_PREFIX } from "./d1-retention-archive-receipts";

const table = D1_RETENTION_TABLES.tedi_call_costs!;
const archivePrefix = `${D1_ARCHIVE_PREFIX}${table.tableName}/${D1_RETENTION_PLATFORM_ARCHIVE_OWNER}/`;
const archiveSuffix = /^[^/\\\u0000-\u001f]+-([a-f0-9]{64})\.ndjson\.gz$/u;
const provider = "workers-ai";

export function platformCallCostArchiveDigest(key: string): string | undefined {
	if (!key.startsWith(archivePrefix)) return;
	const [day, filename, ...rest] = key.slice(archivePrefix.length).split("/");
	if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !filename || rest.length)
		return;
	return archiveSuffix.exec(filename)?.[1];
}

async function listArchiveDay(bucket: R2Bucket, day: string) {
	const page = await bucket.list({
		prefix: `${archivePrefix}${day}/`,
		limit: 20,
	});
	return {
		keys: page.objects
			.map(({ key }) => key)
			.filter((key) => platformCallCostArchiveDigest(key) !== undefined),
		truncated: page.truncated,
	};
}

async function readArchiveRow(
	bucket: R2Bucket,
	key: string,
	id: string,
): Promise<{ row: D1RetentionRow | null; sha256: string | null }> {
	const digest = platformCallCostArchiveDigest(key);
	if (!digest) throw new Error("Invalid platform call-cost archive key");
	const object = await bucket.get(key);
	if (!object) return { row: null, sha256: null };
	if (
		object.size > 2 * 1024 * 1024 ||
		object.customMetadata?.organizationId !==
			D1_RETENTION_PLATFORM_ARCHIVE_OWNER ||
		object.customMetadata?.table !== table.tableName
	) {
		await object.body.cancel();
		throw new Error("Unexpected platform call-cost archive metadata");
	}
	const bytes = await object.arrayBuffer();
	if ((await sha256Hex(bytes)) !== digest)
		throw new Error("Platform call-cost archive checksum mismatch");

	const reader = new Blob([bytes])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
	let length = 0;
	let ndjson = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			length += chunk.value.byteLength;
			if (length > 4 * 1024 * 1024)
				throw new Error("Archive exceeds read limit");
			ndjson += decoder.decode(chunk.value, { stream: true });
		}
		ndjson += decoder.decode();
	} finally {
		await reader.cancel();
	}

	let row: D1RetentionRow | null = null;
	for (const line of ndjson.trimEnd().split("\n")) {
		const candidate: D1RetentionRow = JSON.parse(line);
		if (candidate?.id !== id) continue;
		if (row || !platformCallCostCanBeCopied(candidate))
			throw new Error("Unexpected row in platform call-cost archive");
		row = candidate;
	}
	return { row, sha256: digest };
}

type RowReport = NonNullable<PlatformCallCostParityOutput["row"]>;

function compareCopy(
	id: string,
	core: D1RetentionRow | null,
	copy: D1RetentionRow | null | undefined,
): RowReport["logs"] {
	if (copy === undefined)
		return { status: "unavailable", divergentColumns: [] };
	if (copy === null) return { status: "missing", divergentColumns: [] };
	if (core === null) return { status: "uncompared", divergentColumns: [] };
	const comparison = verifyD1LogsCopy(table, [core], new Map([[id, copy]]));
	return comparison.mismatched.length
		? {
				status: "mismatch",
				divergentColumns: comparison.divergentColumns[id] ?? [],
			}
		: { status: "match", divergentColumns: [] };
}

async function readRow(
	db: DbClient,
	logs: DbQueryClient | undefined,
	bucket: R2Bucket | undefined,
	{ id, archiveKey }: NonNullable<PlatformCallCostParityInput["row"]>,
): Promise<RowReport> {
	const [core, copy, archive] = await Promise.all([
		readPlatformCallCostRetentionRow(db, id),
		logs && readPlatformCallCostLogsRow(logs, id),
		archiveKey && bucket ? readArchiveRow(bucket, archiveKey, id) : undefined,
	]);
	const gatewayLogId = core?.gateway_log_id;
	const coreIdentity =
		core && typeof gatewayLogId === "string"
			? {
					gatewayLogId,
					gatewayIdentity: await readCallCostGatewayIdentity(
						db,
						id,
						gatewayLogId,
					),
					fingerprint: await sha256Hex(
						JSON.stringify(
							Object.keys(core)
								.sort()
								.filter((column) => !column.startsWith("__"))
								.map((column) => [column, core[column]]),
						),
					),
				}
			: null;
	return {
		id,
		core: coreIdentity,
		logs: compareCopy(id, core, copy),
		archive: archiveKey
			? {
					...compareCopy(id, core, archive?.row),
					sha256: archive?.sha256 ?? null,
				}
			: null,
	};
}

async function readBilling(
	db: DbClient,
	window: NonNullable<PlatformCallCostParityInput["billing"]>,
) {
	const [spend, reconciliation] = await Promise.all([
		getProviderSpendWindowTotals(db, {
			provider,
			since: window.periodStart,
			platformWindow: { until: window.periodEnd },
		}),
		readBillingProviderReconciliation(db, { provider, ...window }),
	]);
	return { provider, ...window, spend, reconciliation } as const;
}

export async function readPlatformCallCostParitySnapshot(params: {
	db: DbClient;
	logs?: DbQueryClient;
	bucket?: R2Bucket;
	input: PlatformCallCostParityInput;
}): Promise<
	Pick<PlatformCallCostParityOutput, "policy" | "archive" | "row" | "billing">
> {
	const { db, logs, bucket, input } = params;
	const [policy, archive, row, billing] = await Promise.all([
		readCallCostRetentionPolicy(db),
		input.archiveDay && bucket
			? listArchiveDay(bucket, input.archiveDay)
			: null,
		input.row ? readRow(db, logs, bucket, input.row) : null,
		input.billing ? readBilling(db, input.billing) : null,
	]);
	return {
		policy: policy && {
			mode: policy.mode,
			keepDays: policy.keepDays,
			effectiveKeepDays: d1RetentionEffectiveKeepDays(table, policy),
			maxRowsPerRun: policy.maxRowsPerRun,
			lastRunAt: policy.lastRunAt,
			archivedRowsTotal: policy.archivedRowsTotal,
			deletedRowsTotal: policy.deletedRowsTotal,
			updatedAt: policy.updatedAt,
			problem: d1RetentionPolicyProblem(policy),
		},
		archive,
		row,
		billing,
	};
}
