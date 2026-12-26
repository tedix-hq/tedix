/**
 * Counts saved files and knowledge graph records that name a billing read, for
 * the count of every store (Work bb615848), and takes quoted answers out. No
 * name or text of one is reported.
 */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { cleanSavedText } from "@tedix/api-contract/utils/withhold-quoting-rows";
import { namesBillingRead } from "@tedix/api-contract/utils/withheld-billing";
import {
	findFileOrganization,
	keepOriginal,
} from "@tedix/db/queries/billing-figure-withholding";
import { runCypherWithParams } from "../integrations/graph-db/client";
import { placedFileReader } from "../placed-relay";
import type { BaseContext } from "../rpc/context";
import type { ProductionReportRunInput } from "./production-reports-types";

export const FILE_BUCKETS = [
	"R2_BUCKET",
	"TEDI_R2_BUCKET",
	"SKILL_ARTIFACTS",
	"CONTENT_CMS_BUCKET",
] as const;
export type FileBucket = (typeof FILE_BUCKETS)[number];
const LISTED_FILES = 1_000;
/** A whole listing of archived rows can take minutes to decode. */
const ARCHIVE_PAGE_BYTES = 8 * 1024 * 1024;
/** A listed page is read in parts of this size, each by a job runner. */
const PART_FILES = 100;
/** One job opens six connections at a time, whatever it asks for. */
const FILE_READS = 6;
/** A larger file is held as a whole only once it is known to name a read. */
const HELD_BYTES = 256 * 1024;
/** Of a larger file only is known whether it names a read. */
const FILE_BYTES = 4 * 1024 * 1024;
const FILE_RESERVE_MS = 3_000;
/** Files without texts. `isRowFile` names the parquet files that hold some. */
const NOT_TEXT =
	/\.(?:parquet|png|jpe?g|gif|webp|avif|ico|svg|mp[34]|m4a|wav|webm|mov|woff2?|ttf|wasm|onnx)$/i;
const NOT_TEXT_TYPE = /^(?:image|audio|video|font)\//;

/** Stores are read in these ranges of names, side by side. */
const BOUNDS = ["", "2", "4", "6", "8", "a", "c", "e", "g", "p", ""];
/** `<store> <from>-<to>` for each range. */
export const FILE_RANGES = FILE_BUCKETS.flatMap((bucket) =>
	bucket === "CONTENT_CMS_BUCKET"
		? [`${bucket} -`]
		: BOUNDS.slice(1).map((to, at) => `${bucket} ${BOUNDS[at]}-${to}`),
);

/**
 * Files that readers open as saved, so quoted answers leave the file itself.
 * Others are only read with a checksum of their bytes: there the reader takes
 * the answers out (session logs, app results, Home results), or nobody is
 * served the file.
 */
const CLEANED_KINDS: readonly (readonly [string, RegExp])[] = [
	["agent files", /^[^/]+\/artifacts\//],
	["recorded agent runs", /^(?:kernel\/)?[^/]+\/harness\//],
	["skill run results", /^[^/]+\/bodies\//],
	["workspace-files", /^workspace-files\//],
	["workstation records", /^orgs\/[^/]+\/tedis\//],
	// An agent's own folder and mail, under its id.
	["by owner", /^[\da-f]{8}-[\da-f-]{27}\//],
];

/** Written before old rows leave a log database; nothing serves these files. */
const ROW_ARCHIVE = /^d1-archive\//;

/** Folders the code names, never one that a person or agent named. */
const folder = (key: string) => {
	if (ROW_ARCHIVE.test(key)) return "archived database rows";
	const kind = CLEANED_KINDS.find(([, pattern]) => pattern.test(key));
	if (kind) return kind[0];
	const [first = ""] = key.split("/");
	return key.includes("/") && /^[a-z][a-z-]{2,30}$/.test(first)
		? first
		: "other files";
};

/** Counts per folder and column. No name or text of a file is in it. */
type FileCounts = Record<string, Record<string, number>>;

/** What part of a page holds, and which of its files quote an answer. */
export interface FilePart {
	counts: FileCounts;
	quoting: string[];
}

function addCounts(total: FileCounts, more: FileCounts): void {
	for (const [table, counts] of Object.entries(more)) {
		const sum = (total[table] ??= {});
		for (const [column, count] of Object.entries(counts))
			sum[column] = (sum[column] ?? 0) + count;
	}
}

const isPacked = (text: string) => text.slice(0, 1_000).includes("\0");

/** Whether a long text names a read; it is never held as a whole. */
async function scan(
	stream: ReadableStream<Uint8Array>,
): Promise<"packed" | "named" | "read"> {
	const decoder = new TextDecoder();
	let tail = "";
	let first = true;
	// Leaving the loop early also ends the download.
	for await (const chunk of stream) {
		const text = tail + decoder.decode(chunk, { stream: true });
		if (first && isPacked(text)) return "packed";
		first = false;
		if (namesBillingRead(text)) return "named";
		tail = text.slice(-100);
	}
	return "read";
}

/** Old rows of the audit log and of agents' calls, as product reads open them. */
const isRowFile = (key: string) => /^pg-archive\/.*\.parquet$/.test(key);

/**
 * Whether archived rows name a read, and whether one quotes its answer. Their
 * columns hold each text as it is, between lengths that contain a zero byte, so
 * one value is held at a time.
 */
async function scanRows(
	stream: ReadableStream<Uint8Array>,
): Promise<{ named: boolean; quoting: boolean }> {
	const decoder = new TextDecoder();
	const found = { named: false, quoting: false };
	const judge = (value: string) => {
		if (!namesBillingRead(value)) return;
		found.named = true;
		// The next value's length follows a JSON text.
		const text = /^[[{]/.test(value)
			? value.slice(
					0,
					Math.max(value.lastIndexOf("}"), value.lastIndexOf("]")) + 1,
				)
			: value;
		found.quoting ||= cleanSavedText(text) !== text;
	};
	let tail = "";
	for await (const chunk of stream) {
		const values = (tail + decoder.decode(chunk, { stream: true })).split("\0");
		tail = values.pop()!;
		values.forEach(judge);
	}
	judge(tail);
	return found;
}

/** What a file is, with its text when it names a read. */
async function readFile(
	bucket: Pick<R2Bucket, "get">,
	key: string,
): Promise<{
	is: "packed" | "read" | "named" | "large";
	text?: string;
	quoting?: boolean;
}> {
	const file = await bucket.get(key);
	// Deleted since it was listed.
	if (!file) return { is: "read" };
	if (isRowFile(key)) {
		const { named, quoting } = await scanRows(
			file.body as ReadableStream<Uint8Array>,
		);
		return { is: named ? "named" : "read", quoting };
	}
	const zipped =
		key.endsWith(".gz") || file.httpMetadata?.contentEncoding === "gzip";
	const large = file.size > FILE_BYTES;
	if (!zipped && file.size <= HELD_BYTES) {
		const text = await file.text();
		if (isPacked(text)) return { is: "packed" };
		return namesBillingRead(text) ? { is: "named", text } : { is: "read" };
	}
	const plain = (body: R2ObjectBody["body"]) =>
		zipped
			? body.pipeThrough(new DecompressionStream("gzip"))
			: (body as ReadableStream<Uint8Array>);
	const is = await scan(plain(file.body));
	if (is !== "named") return { is };
	const again = large ? null : await bucket.get(key);
	return again
		? { is, text: await new Response(plain(again.body)).text() }
		: { is: "large" };
}

/** What these files hold, for one part of a page. */
export async function readFilePart(
	bucket: Pick<R2Bucket, "get">,
	keys: readonly string[],
): Promise<FilePart> {
	const part: FilePart = { counts: {}, quoting: [] };
	const queue = [...keys];
	const reader = async () => {
		for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
			const table = folder(key);
			const add = (column: string) =>
				addCounts(part.counts, { [table]: { [column]: 1 } });
			const file = await readFile(bucket, key)
				.catch(() => readFile(bucket, key))
				.catch(() => null);
			if (!file) {
				add("failed");
				continue;
			}
			add(file.is === "packed" ? "packed" : "filesRead");
			if (file.is === "large") add("skipped");
			if (file.is === "large" || file.is === "named") add("rows");
			const quoting =
				file.quoting ??
				(file.text !== undefined && cleanSavedText(file.text) !== file.text);
			if (!quoting) continue;
			add("quoting");
			part.quoting.push(key);
		}
	};
	await Promise.all(Array.from({ length: FILE_READS }, reader));
	return part;
}

export type ReadPart = (
	name: FileBucket,
	keys: string[],
	/** Which part of which range this is. */
	slot: string,
) => Promise<FilePart>;

/** Takes the quoted answers out of a file; the main database keeps its text. */
async function cleanFile(
	db: BaseContext["db"],
	name: FileBucket,
	bucket: R2Bucket,
	key: string,
): Promise<"cleaned" | "notCleaned" | null> {
	if (!CLEANED_KINDS.some(([, pattern]) => pattern.test(key))) return null;
	const [file, organizationId] = await Promise.all([
		bucket.get(key),
		findFileOrganization(db, key),
	]);
	// Deleted since, or the agent it belonged to is gone.
	if (!file || !organizationId) return "notCleaned";
	const text = await file.text();
	const next = cleanSavedText(text);
	if (next === text) return "notCleaned";
	const { httpMetadata, customMetadata, uploaded, etag } = file;
	await keepOriginal(
		db,
		{
			source: `saved files ${name}`,
			key,
			organizationId,
			record: { text },
			sourceCreatedAt: uploaded.toISOString(),
		},
		new Date(),
	);
	// Saved over in between: the next count reads it again.
	const saved = await bucket.put(key, next, {
		httpMetadata,
		customMetadata,
		onlyIf: { etagMatches: etag },
	});
	return saved ? "cleaned" : "notCleaned";
}

export async function countFiles(
	input: ProductionReportRunInput,
	range: string,
	readPart: ReadPart = placedFileReader(input.context.env),
	/** Files saved before this day and time were read by an earlier count. */
	since?: string,
) {
	const [name = "", bounds = "-"] = range.split(" ");
	const [start = "", end = ""] = bounds.split("-");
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
	const from = since ? Date.parse(since) : 0;
	const total: FileCounts = {};
	let cursor: string | null = input.cursor ?? start;
	while (cursor !== null && input.deadline - Date.now() > FILE_RESERVE_MS) {
		const { objects, truncated }: R2Objects = await bucket.list({
			limit: LISTED_FILES,
			startAfter: cursor,
			include: ["httpMetadata"],
		});
		const inRange = end ? objects.filter(({ key }) => key < end) : objects;
		const keys: string[] = [];
		let archiveBytes = 0;
		let resumeAfter: string | undefined;
		for (const { key, uploaded, httpMetadata, size } of inRange) {
			if (
				uploaded.getTime() < from ||
				NOT_TEXT_TYPE.test(httpMetadata?.contentType ?? "")
			)
				continue;
			if (isRowFile(key)) {
				// Always admit the first file, even if it alone exceeds the budget.
				if (keys.length && archiveBytes + size > ARCHIVE_PAGE_BYTES) {
					resumeAfter = keys.at(-1);
					break;
				}
				archiveBytes += size;
			} else if (NOT_TEXT.test(key)) continue;
			keys.push(key);
		}
		const parts: string[][] = [];
		while (keys.length) parts.push(keys.splice(0, PART_FILES));
		for (const { counts, quoting } of await Promise.all(
			parts.map((part, at) => readPart(bucketName, part, `${range}:${at}`)),
		)) {
			addCounts(total, counts);
			for (const key of quoting) {
				const result = await cleanFile(
					input.context.db,
					bucketName,
					bucket,
					key,
				);
				if (result) addCounts(total, { [folder(key)]: { [result]: 1 } });
			}
		}
		// Save progress before asking for the remainder of this listing.
		if (resumeAfter) {
			cursor = resumeAfter;
			break;
		}
		cursor =
			truncated && inRange.length === objects.length
				? (objects.at(-1)?.key ?? null)
				: null;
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
					source: `graph ${kind} ${label}`,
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
