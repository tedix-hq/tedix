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
const LISTED_FILES = 500;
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

export async function countFiles(
	input: ProductionReportRunInput,
	name: string,
	/** Files saved before this day and time were read by an earlier count. */
	since?: string,
) {
	const env = input.context.env as unknown as Record<
		string,
		R2Bucket | undefined
	>;
	const bucket = env[name];
	if (!bucket)
		return {
			rows: [{ store: `files ${name}`, failed: 1 }],
			complete: false,
			nextCursor: null,
		};
	const { objects, truncated } = await bucket.list({
		limit: LISTED_FILES,
		startAfter: input.cursor,
		include: ["httpMetadata"],
	});
	const from = since ? Date.parse(since) : 0;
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
			batch.map(async ({ key, size, uploaded, httpMetadata }) => {
				if (
					uploaded.getTime() < from ||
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
		nextCursor: more ? (objects[at - 1]?.key ?? input.cursor ?? "") : null,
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
