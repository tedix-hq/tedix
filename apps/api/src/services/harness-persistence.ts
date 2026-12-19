import {
	type JsonValue,
	JsonValueSchema,
} from "@tedix/api-contract/schemas/common";
import { HarnessEvalRunReportSchema } from "@tedix/api-contract/schemas/harness-eval-report";
import type {
	HarnessEvalResult,
	HarnessEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import {
	type HarnessSubjectTraceBundle,
	type TraceBundle,
	TraceBundleWorkstationSchema,
} from "@tedix/api-contract/schemas/harness-trace-bundle";
import type {
	HarnessSubjectVersion,
	HarnessVersion,
} from "@tedix/api-contract/schemas/harness-version";
import { listEvalResults as listEvalResultRows } from "@tedix/db/queries/harness-version/eval-readers";
import { listEvalRuns as listEvalRunRows } from "@tedix/db/queries/harness-version/evaluations";
import { ensureActiveKernelHarnessVersion as ensureActiveKernelHarnessVersionRow } from "@tedix/db/queries/harness-version/subjects";
import {
	listHarnessSubjectTraceBundles as listHarnessSubjectTraceBundleRows,
	listTraceBundles as listTraceBundleRows,
} from "@tedix/db/queries/harness-version/trace-bundles";
import {
	getActiveHarnessVersion as getActiveHarnessVersionRow,
	getHarnessVersionById as getHarnessVersionRowById,
	listHarnessVersions as listHarnessVersionRows,
} from "@tedix/db/queries/harness-version/versions";
import type {
	HarnessEvalResultRow,
	HarnessEvalRunRow,
} from "@tedix/db/schema/harness-evaluations";
import type {
	HarnessSubjectTraceBundleRow,
	TraceBundleRow,
} from "@tedix/db/schema/harness-trace-bundles";
import type {
	HarnessSubjectVersionRow,
	HarnessVersionRow,
} from "@tedix/db/schema/harness-versions";
import { readHarnessEvalResultBody } from "./harness-eval-archive";
import { readHarnessSubjectTraceBundleBody } from "./harness-subject-trace-bundle-archive";
import { readTraceBundleBody } from "./trace-bundle-archive";

function jsonObject(
	value: Record<string, unknown> | null,
	boundary: string,
): Record<string, JsonValue> | undefined {
	if (value === null) return undefined;
	const parsed = JsonValueSchema.parse(value);
	if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
		throw new TypeError(`${boundary} must be a JSON object`);
	}
	return parsed;
}

function harnessVersionRowToContract(row: HarnessVersionRow): HarnessVersion {
	return {
		...row,
		orgId: row.orgId ?? undefined,
		runtimeKind: row.runtimeKind ?? undefined,
		components: row.components ?? {},
		metadata: jsonObject(row.metadata, "harness_versions.metadata"),
	};
}

function harnessSubjectVersionRowToContract(
	row: HarnessSubjectVersionRow,
): HarnessSubjectVersion {
	return {
		...row,
		orgId: row.orgId ?? undefined,
		runtimeKind: row.runtimeKind ?? undefined,
		components: row.components ?? {},
		metadata: jsonObject(row.metadata, "harness_subject_versions.metadata"),
	};
}

function harnessEvalResultRowToContract(
	row: HarnessEvalResultRow,
): HarnessEvalResult {
	const {
		archiveBodySha256: _digest,
		archiveBodyBytes: _bytes,
		...result
	} = row;
	return {
		...result,
		orgId: row.orgId ?? undefined,
		gates: row.gates ?? {},
		metadata: jsonObject(row.metadata, "harness_eval_results.metadata"),
	};
}

function harnessEvalRunRowToContract(row: HarnessEvalRunRow): HarnessEvalRun {
	return {
		...row,
		orgId: row.orgId ?? undefined,
		report:
			row.report === null
				? undefined
				: HarnessEvalRunReportSchema.parse(row.report),
		metadata: jsonObject(row.metadata, "harness_eval_runs.metadata"),
	};
}

function traceWorkstation(metadata: Record<string, unknown> | undefined) {
	const parsed = TraceBundleWorkstationSchema.safeParse(metadata?.workstation);
	return parsed.success ? parsed.data : null;
}

function traceBundleRowToContract(row: TraceBundleRow): TraceBundle {
	const {
		archiveBodySha256: _digest,
		archiveBodyBytes: _bytes,
		...trace
	} = row;
	const metadata = jsonObject(row.metadata, "trace_bundles.metadata");
	return {
		...trace,
		orgId: row.orgId ?? undefined,
		conversationId: row.conversationId ?? undefined,
		outcome: row.outcome ?? undefined,
		eventIds: row.eventIds ?? [],
		rationaleRecordIds: row.rationaleRecordIds ?? [],
		artifactIds: row.artifactIds ?? [],
		metadata,
		workstation: traceWorkstation(metadata),
	};
}

function harnessSubjectTraceBundleRowToContract(
	row: HarnessSubjectTraceBundleRow,
): HarnessSubjectTraceBundle {
	const {
		archiveBodySha256: _digest,
		archiveBodyBytes: _bytes,
		...trace
	} = row;
	const metadata = jsonObject(
		row.metadata,
		"harness_subject_trace_bundles.metadata",
	);
	return {
		...trace,
		orgId: row.orgId ?? undefined,
		conversationId: row.conversationId ?? undefined,
		outcome: row.outcome ?? undefined,
		eventIds: row.eventIds ?? [],
		rationaleRecordIds: row.rationaleRecordIds ?? [],
		artifactIds: row.artifactIds ?? [],
		metadata,
		workstation: traceWorkstation(metadata),
	};
}

export async function getActiveHarnessVersion(
	...args: Parameters<typeof getActiveHarnessVersionRow>
) {
	const row = await getActiveHarnessVersionRow(...args);
	return row ? harnessVersionRowToContract(row) : null;
}

export async function ensureActiveKernelHarnessVersion(
	...args: Parameters<typeof ensureActiveKernelHarnessVersionRow>
) {
	const result = await ensureActiveKernelHarnessVersionRow(...args);
	return {
		...result,
		version: harnessSubjectVersionRowToContract(result.version),
	};
}

export async function getHarnessVersionById(
	...args: Parameters<typeof getHarnessVersionRowById>
) {
	const row = await getHarnessVersionRowById(...args);
	return row ? harnessVersionRowToContract(row) : null;
}

export async function listHarnessVersions(
	...args: Parameters<typeof listHarnessVersionRows>
) {
	return (await listHarnessVersionRows(...args)).map(
		harnessVersionRowToContract,
	);
}

// Leave room for other Worker I/O and cap the number of bodies decoded at once.
const ARCHIVE_READ_BATCH_SIZE = 4;

async function readArchivePage<Row, Result>(
	rows: Row[],
	read: (row: Row) => Promise<Result>,
): Promise<Result[]> {
	const results: Result[] = [];
	for (
		let offset = 0;
		offset < rows.length;
		offset += ARCHIVE_READ_BATCH_SIZE
	) {
		const batch = rows.slice(offset, offset + ARCHIVE_READ_BATCH_SIZE);
		results.push(...(await Promise.all(batch.map(read))));
	}
	return results;
}

export async function listTraceBundles(
	bucket: R2Bucket,
	...args: Parameters<typeof listTraceBundleRows>
) {
	const [, options] = args;
	const rows = await listTraceBundleRows(...args);
	return readArchivePage(rows, async (row) => {
		const { summary, metadata } = await readTraceBundleBody(
			bucket,
			row,
			options.bodyPlane,
		);
		return traceBundleRowToContract({ ...row, summary, metadata });
	});
}

export async function listHarnessSubjectTraceBundles(
	bucket: R2Bucket,
	...args: Parameters<typeof listHarnessSubjectTraceBundleRows>
) {
	const [, options] = args;
	const rows = await listHarnessSubjectTraceBundleRows(...args);
	return readArchivePage(rows, async (row) => {
		const { summary, metadata } = await readHarnessSubjectTraceBundleBody(
			bucket,
			row,
			options.bodyPlane ?? "shared",
		);
		return harnessSubjectTraceBundleRowToContract({
			...row,
			summary,
			metadata,
		});
	});
}

export async function listEvalResults(
	bucket: R2Bucket,
	...args: Parameters<typeof listEvalResultRows>
) {
	const rows = await listEvalResultRows(...args);
	return readArchivePage(rows, async (row) => {
		const { gates, metadata } = await readHarnessEvalResultBody(bucket, row);
		return harnessEvalResultRowToContract({ ...row, gates, metadata });
	});
}

export async function listEvalRuns(
	...args: Parameters<typeof listEvalRunRows>
) {
	return (await listEvalRunRows(...args)).map(harnessEvalRunRowToContract);
}
