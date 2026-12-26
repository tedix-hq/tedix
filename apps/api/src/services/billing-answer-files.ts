/**
 * Counts saved files and knowledge graph records that name a billing read, for
 * the count of every store (Work bb615848). No name or text of one is returned.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { namesBillingRead } from "@tedix/api-contract/utils/withheld-billing";
import { runCypherWithParams } from "../integrations/graph-db/client";
import type { ProductionReportRunInput } from "./production-reports-types";

export const FILES_CURSOR = "files:";
export const GRAPH_CURSOR = "graph:";

const BUCKETS = [
	"R2_BUCKET",
	"TEDI_R2_BUCKET",
	"SKILL_ARTIFACTS",
	"CONTENT_CMS_BUCKET",
] as const;
const LISTED_FILES = 500;
const FILE_READS = 8;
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

export async function countFiles(input: ProductionReportRunInput) {
	const env = input.context.env as unknown as Record<
		string,
		R2Bucket | undefined
	>;
	const [index = "0", startAfter] = (input.cursor ?? "")
		.slice(FILES_CURSOR.length)
		.split("|")
		.map(decodeURIComponent);
	const name = BUCKETS[Number(index)]!;
	const following =
		Number(index) + 1 < BUCKETS.length
			? `${FILES_CURSOR}${Number(index) + 1}`
			: null;
	const bucket = env[name];
	if (!bucket)
		return {
			rows: [{ store: `files ${name}`, failed: 1 }],
			complete: false,
			nextCursor: following,
		};
	const { objects, truncated } = await bucket.list({
		limit: LISTED_FILES,
		startAfter,
		include: ["httpMetadata"],
	});
	const tables = new Map<string, Record<string, number>>();
	const add = (key: string, column: string) => {
		const table = folder(key);
		const counts = tables.get(table) ?? {};
		counts[column] = (counts[column] ?? 0) + 1;
		tables.set(table, counts);
	};
	let at = 0;
	while (at < objects.length && input.deadline - Date.now() > FILE_RESERVE_MS) {
		const batch = objects.slice(at, at + FILE_READS);
		await Promise.all(
			batch.map(async ({ key, size, httpMetadata }) => {
				if (
					NOT_TEXT.test(key) ||
					NOT_TEXT_TYPE.test(httpMetadata?.contentType ?? "")
				)
					return;
				if (size > FILE_BYTES) return add(key, "skipped");
				const text = await bucket
					.get(key)
					.then((file) => file?.text())
					.catch(() => null);
				if (text === null) return add(key, "failed");
				add(key, "filesRead");
				if (!text || !namesBillingRead(text)) return;
				add(key, "rows");
				if (withoutQuotedAnswers(text) !== text) add(key, "quoting");
			}),
		);
		at += batch.length;
	}
	const more = at < objects.length || truncated;
	return {
		rows: [...tables].map(([table, counts]): ProductionReportRow => ({
			store: `files ${name}`,
			table,
			...counts,
		})),
		complete: true,
		nextCursor:
			more && at > 0
				? `${FILES_CURSOR}${index}|${encodeURIComponent(objects[at - 1]!.key)}`
				: more
					? (input.cursor ?? null)
					: following,
	};
}

/** Text of each record or link that names a read; judged here and dropped. */
const GRAPH_READS = (["node", "link"] as const).map((kind) => ({
	kind,
	query: `MATCH ${kind === "node" ? "(n)" : "()-[n]->()"}
		WITH n, [k IN keys(n) | toStringOrNull(n[k])] AS texts
		WHERE any(t IN texts WHERE t IS NOT NULL AND any(name IN $names WHERE t CONTAINS name))
		RETURN ${kind === "node" ? "labels(n)[0]" : "type(n)"} AS label, texts LIMIT 5000`,
}));

export async function countGraph({
	context,
}: ProductionReportRunInput): Promise<{
	rows: ProductionReportRow[];
	complete: boolean;
	nextCursor: null;
}> {
	const rows: ProductionReportRow[] = [];
	for (const { kind, query } of GRAPH_READS) {
		const tables = new Map<string, { rows: number; quoting: number }>();
		for (const { label, texts } of await runCypherWithParams(
			context.env,
			query,
			{ names: [...BILLING_FIGURE_TOOLS] },
		)) {
			const total = tables.get(String(label)) ?? { rows: 0, quoting: 0 };
			total.rows++;
			const record = Object.fromEntries(
				(texts as JsonValue[]).map((text, at) => [`text${at}`, text]),
			);
			if (withoutQuotedAnswers(record) !== record) total.quoting++;
			tables.set(String(label), total);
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
