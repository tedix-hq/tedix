/**
 * Counts saved files and knowledge graph records that name a billing read, for
 * the count of every store (Work bb615848). No name or text of one is reported.
 */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { namesBillingRead } from "@tedix/api-contract/utils/withheld-billing";
import { keepOriginal } from "@tedix/db/queries/billing-figure-withholding";
import { runCypherWithParams } from "../integrations/graph-db/client";
import type { ProductionReportRunInput } from "./production-reports-types";

export const FILE_BUCKETS = [
	"R2_BUCKET",
	"TEDI_R2_BUCKET",
	"SKILL_ARTIFACTS",
	"CONTENT_CMS_BUCKET",
] as const;
type FileBucket = (typeof FILE_BUCKETS)[number];
const LISTED_FILES = 500;
/** A listed page is read in parts of this size, each in a call of its own. */
const PART_FILES = 50;
/** One call opens six connections at a time, whatever it asks for. */
const FILE_READS = 6;
/** Larger text is not read; it is counted as skipped. */
const FILE_BYTES = 4 * 1024 * 1024;
const FILE_RESERVE_MS = 3_000;
/** The archived event tables have their own count. */
const NOT_TEXT =
	/\.(?:parquet|png|jpe?g|gif|webp|avif|ico|svg|mp[34]|m4a|wav|webm|mov|woff2?|ttf|wasm|onnx)$/i;
const NOT_TEXT_TYPE = /^(?:image|audio|video|font)\//;

/** Folders the code names, never one that a person or agent named. */
const folder = (key: string) => {
	const [first = ""] = key.split("/");
	return key.includes("/") && /^[a-z][a-z-]{2,30}$/.test(first)
		? first
		: "by owner";
};

/** Counts per folder and column. No name or text of a file is in it. */
export type FileCounts = Record<string, Record<string, number>>;

function addCounts(total: FileCounts, more: FileCounts): void {
	for (const [table, counts] of Object.entries(more)) {
		const sum = (total[table] ??= {});
		for (const [column, count] of Object.entries(counts))
			sum[column] = (sum[column] ?? 0) + count;
	}
}

/** What these files hold, for one part of a page. */
export async function readFilePart(
	bucket: Pick<R2Bucket, "get">,
	keys: readonly string[],
): Promise<FileCounts> {
	const counts: FileCounts = {};
	const queue = [...keys];
	const reader = async () => {
		for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
			const table = folder(key);
			const add = (column: string) =>
				addCounts(counts, { [table]: { [column]: 1 } });
			const text = await bucket
				.get(key)
				.then((file) => file?.text())
				.catch(() => null);
			if (text === null) {
				add("failed");
				continue;
			}
			add("filesRead");
			if (!text || !namesBillingRead(text)) continue;
			add("rows");
			if (withoutQuotedAnswers(text) !== text) add("quoting");
		}
	};
	await Promise.all(Array.from({ length: FILE_READS }, reader));
	return counts;
}

type ReadPart = (name: FileBucket, keys: string[]) => Promise<FileCounts>;

/** Every part is a call to this Worker, with connections of its own. */
const readInOwnCall: ReadPart = async (name, keys) => {
	const { exports } = await import("cloudflare:workers");
	const { InternalEntrypoint } = exports as unknown as {
		InternalEntrypoint: { countBillingFiles: ReadPart };
	};
	return InternalEntrypoint.countBillingFiles(name, keys);
};

export async function countFiles(
	input: ProductionReportRunInput,
	name: string,
	readPart: ReadPart = readInOwnCall,
) {
	const bucketName = FILE_BUCKETS.find((bucket) => bucket === name);
	const bucket =
		bucketName &&
		(input.context.env as unknown as Record<string, R2Bucket | undefined>)[
			bucketName
		];
	if (!bucket)
		return {
			rows: [{ store: `files ${name}`, failed: 1 }],
			complete: false,
			nextCursor: null,
		};
	const total: FileCounts = {};
	let cursor: string | null = input.cursor ?? "";
	while (cursor !== null && input.deadline - Date.now() > FILE_RESERVE_MS) {
		const { objects, truncated }: R2Objects = await bucket.list({
			limit: LISTED_FILES,
			startAfter: cursor,
			include: ["httpMetadata"],
		});
		const keys: string[] = [];
		for (const { key, size, httpMetadata } of objects) {
			if (
				NOT_TEXT.test(key) ||
				NOT_TEXT_TYPE.test(httpMetadata?.contentType ?? "")
			)
				continue;
			if (size > FILE_BYTES)
				addCounts(total, { [folder(key)]: { skipped: 1 } });
			else keys.push(key);
		}
		const parts: string[][] = [];
		while (keys.length) parts.push(keys.splice(0, PART_FILES));
		for (const counts of await Promise.all(
			parts.map((part) => readPart(bucketName, part)),
		))
			addCounts(total, counts);
		cursor = truncated ? (objects.at(-1)?.key ?? null) : null;
	}
	return {
		rows: Object.entries(total).map(([table, counts]): ProductionReportRow => ({
			store: `files ${name}`,
			table,
			...counts,
		})),
		complete: true,
		nextCursor: cursor,
	};
}

/** The texts of each record or link that names a read; judged here. */
const GRAPH_READS = (["node", "link"] as const).map((kind) => {
	const match = kind === "node" ? "(n)" : "()-[n]->()";
	return {
		kind,
		query: `MATCH ${match}
			WITH n, [k IN keys(n) WHERE toStringOrNull(n[k]) = n[k] | [k, n[k]]] AS texts
			WHERE any(t IN texts WHERE any(name IN $names WHERE t[1] CONTAINS name))
			RETURN ${kind === "node" ? "labels(n)[0]" : "type(n)"} AS label,
				elementId(n) AS id, texts LIMIT 5000`,
		update: `MATCH ${match} WHERE elementId(n) = $id SET n += $texts`,
	};
});

/** Counts graph records that name a read; takes quoted answers out. */
export async function countGraph({
	context,
}: ProductionReportRunInput): Promise<{
	rows: ProductionReportRow[];
	complete: boolean;
	nextCursor: null;
}> {
	const rows: ProductionReportRow[] = [];
	for (const { kind, query, update } of GRAPH_READS) {
		const tables = new Map<
			string,
			{ rows: number; quoting: number; cleaned: number }
		>();
		for (const { label, id, texts } of await runCypherWithParams(
			context.env,
			query,
			{ names: [...BILLING_FIGURE_TOOLS] },
		)) {
			const total = tables.get(String(label)) ?? {
				rows: 0,
				quoting: 0,
				cleaned: 0,
			};
			tables.set(String(label), total);
			total.rows++;
			const record = Object.fromEntries(texts as [string, string][]);
			const next = withoutQuotedAnswers(record);
			if (next === record) continue;
			total.quoting++;
			if (!record.orgId) continue;
			await keepOriginal(
				context.db,
				{
					source: `graph:${kind} ${label}`,
					key: record.id ?? String(id),
					organizationId: record.orgId,
					record,
					sourceCreatedAt: record.createdAt ?? new Date().toISOString(),
				},
				new Date(),
			);
			await runCypherWithParams(context.env, update, { id, texts: next });
			total.cleaned++;
		}
		rows.push(
			{ store: "knowledge graph", tablesRead: 1 },
			...[...tables].map(([label, total]) => ({
				store: "knowledge graph",
				table: `${kind} ${label}`,
				...total,
			})),
		);
	}
	return { rows, complete: true, nextCursor: null };
}
