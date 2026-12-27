/**
 * One-time sweep of stored Output bodies (Work 828f24dc). The count reads every
 * revision of every indexed file from its workspace store and names the shape
 * of its body; the rewrite also stores old shapes again in the current one.
 * Remove this with the read-time migration once a count finds no old shape.
 */
import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { canonicalizeStoredOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { projectSheet } from "@tedix/api-contract/utils/output-merge";
import type {
	OutputQueryResult,
	WorkspaceOutputRuntime,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import {
	countSweepIndex,
	listSweepFiles,
	listSweepIndexRows,
	readdressSweepIndexRow,
	type SweepFile,
	type SweepIndexRow,
} from "@tedix/db/queries/os-workspaces/output-body-sweep";
import {
	sheetBlockManifest,
	type Sheet,
} from "@tedix/workspace-feed/sheet-block-manifest";
import { migrateSheetBlocks } from "@tedix/workspace-feed/sheet-block-migration";
import { readSheetBlocks } from "@tedix/workspace-feed/sheet-blocks";
import { fencedOrganizationBucket } from "./organization-storage-write";
import {
	readOutputRevisionStorage,
	storeOutputRevisionBody,
	type OutputBodyBucket,
} from "./os-output-revision-body-store";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/** Shapes the read-time migration still has to understand. */
const OLD_SHAPES = [
	"row_block_sheet",
	"inline_sheet",
	"sheet_without_workbook",
	"document_without_rich_text",
	"document_without_blocks",
	"presentation_without_deck",
] as const;
type OldShape = (typeof OLD_SHAPES)[number];
/** `not_output_content`: neither an old nor a current body; never rewritten. */
export type BodyShape = OldShape | "current" | "not_output_content";

const FILES_PER_PAGE = 40;
const REVISIONS_PER_FILE = 100;
const STORE_CONCURRENCY = 10;
const BATCH_REVISIONS = 12;
/** Uncompressed bytes one batch may hold; a larger body goes alone. */
const BATCH_BYTES = 8 * 1024 * 1024;
/** Time one batch may take before the page has to end. */
const BATCH_RESERVE_MS = 1_500;
const LISTED_FAILURES = 40;
/** With the failures and totals this stays inside the row limit. */
const LISTED_FLAT_COPIES = 120;

function parseBody(body: string): Record<string, unknown> | null {
	try {
		const value: unknown = JSON.parse(body);
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function outputBodyShape(body: string): BodyShape {
	const value = parseBody(body);
	if (!value) return "not_output_content";
	if (value.sheetBlocks === 1) return "row_block_sheet";
	if (value.sheetBlocks === 2)
		return sheetBlockManifest(body)?.content.workbook
			? "current"
			: "sheet_without_workbook";
	if (value.kind === "video") return "current";
	const rebuilt = canonicalizeStoredOutputContent(value);
	// An empty document is rebuilt every time, to the same text.
	const canonical =
		!rebuilt.canonical ||
		JSON.stringify(rebuilt.content) === JSON.stringify(value);
	switch (value.kind) {
		case "sheet":
			if (value.workbook) return "inline_sheet";
			return canonical ? "not_output_content" : "sheet_without_workbook";
		case "document":
			if (!canonical)
				return value.richText
					? "document_without_blocks"
					: "document_without_rich_text";
			return value.richText ? "current" : "not_output_content";
		case "presentation":
			if (!canonical) return "presentation_without_deck";
			return value.deck ? "current" : "not_output_content";
		default:
			return "not_output_content";
	}
}

const isOld = (shape: BodyShape): shape is OldShape =>
	(OLD_SHAPES as readonly string[]).includes(shape);

/** The sheet without its flat copy, which is always rebuilt from the workbook. */
const authoredSheet = ({ columns: _c, rows: _r, ...authored }: Sheet) =>
	JSON.stringify(authored);

/**
 * Cells whose flat copy shows something else than the workbook beside it. An
 * empty cell and one the flat copy leaves out are the same to a reader.
 */
function flatCopyCells(sheet: Sheet) {
	const { columns, rows } = projectSheet(sheet.workbook);
	const active =
		sheet.workbook.sheets.find(
			(one) => one.id === sheet.workbook.activeSheetId,
		) ?? sheet.workbook.sheets[0]!;
	const shown = (value: unknown) => (value === "" ? null : (value ?? null));
	const cells = {
		differ: 0,
		formulas: 0,
		/** The same text, stored once as text and once as a number or boolean. */
		sameText: 0,
		/** Only one of the two copies holds a value. */
		emptyInFlat: 0,
		emptyInWorkbook: 0,
		labels: JSON.stringify(columns) === JSON.stringify(sheet.columns) ? 0 : 1,
	};
	for (let y = 0; y < Math.max(rows.length, sheet.rows.length); y++) {
		const mine = rows[y] ?? [];
		const flat = sheet.rows[y] ?? [];
		for (let x = 0; x < Math.max(mine.length, flat.length); x++) {
			const [a, b] = [shown(flat[x]), shown(mine[x])];
			if (a === b) continue;
			cells.differ++;
			if (String(active.rows[y]?.[x]?.input ?? "").startsWith("="))
				cells.formulas++;
			if (a === null) cells.emptyInFlat++;
			else if (b === null) cells.emptyInWorkbook++;
			else if (String(a) === String(b)) cells.sameText++;
		}
	}
	return cells;
}

/**
 * Stores an old body in the current shape and returns its new address. A sheet
 * is read back from storage and compared before anything points at it.
 */
export async function storeCurrentOutputBody(
	bucket: OutputBodyBucket,
	organizationId: string,
	body: string,
) {
	const fenced = fencedOrganizationBucket(bucket, organizationId);
	const migrated = await migrateSheetBlocks(fenced, organizationId, body);
	const manifest = migrated ?? sheetBlockManifest(body);
	const source: unknown = manifest
		? await readSheetBlocks(fenced, organizationId, manifest)
		: JSON.parse(body);
	const { content } = canonicalizeStoredOutputContent(source);
	const stored = await storeOutputRevisionBody(
		fenced,
		organizationId,
		// A converted row-block sheet keeps its row ids.
		JSON.stringify(migrated?.content.workbook ? migrated : content),
	);
	const sheet = content as Sheet;
	if (sheet.kind !== "sheet") return stored;
	// Another object misses both body caches, so this reads what was stored.
	const uncached: OutputBodyBucket = {
		get: (key) => bucket.get(key),
		put: () => Promise.reject(new Error("The read back does not write")),
	};
	const { content: written } = await readOutputRevisionStorage(
		{ ...stored, organizationId, content: "" } as Parameters<
			typeof readOutputRevisionStorage
		>[0],
		uncached,
	);
	const saved = sheetBlockManifest(written);
	if (!saved) throw new Error("Stored sheet is not chunked");
	const readBack = await readSheetBlocks(uncached, organizationId, saved);
	if (authoredSheet(readBack) !== authoredSheet(sheet))
		throw new Error("Stored sheet differs from its original");
	return stored;
}

type StoredRevision = OutputQueryResult<"history">[number];

interface SweepItem {
	file: SweepFile;
	revision: number;
	stored?: StoredRevision;
	indexed?: SweepIndexRow;
	/** Its workspace store did not answer. */
	unavailable?: true;
}

type Cursor = SweepFile & { before: number };

const encodeCursor = ({ file, revision }: SweepItem) =>
	[file.workspaceId, file.outputId, file.organizationId, String(revision)]
		.map(encodeURIComponent)
		.join("|");

function decodeCursor(value: string): Cursor {
	const [workspaceId, outputId, organizationId, before] = value
		.split("|")
		.map(decodeURIComponent);
	if (
		!workspaceId ||
		!outputId ||
		!organizationId ||
		!before ||
		!Number.isSafeInteger(Number(before))
	)
		throw new Error("Invalid sweep cursor");
	return { workspaceId, outputId, organizationId, before: Number(before) };
}

const sameFile = (a: SweepFile, b: SweepFile) =>
	a.outputId === b.outputId &&
	a.workspaceId === b.workspaceId &&
	a.organizationId === b.organizationId;

/** One file's revisions below `before`, newest first, from store and index. */
async function readFile(
	runtime: Pick<WorkspaceOutputRuntime, "outputQuery">,
	file: SweepFile,
	rows: readonly SweepIndexRow[],
	before: number,
): Promise<{ items: SweepItem[]; more: boolean }> {
	const indexed = new Map(
		rows
			.filter((row) => sameFile(row, file) && row.revision < before)
			.map((row) => [row.revisionId, row]),
	);
	let history: StoredRevision[] | null = null;
	try {
		history = await runtime.outputQuery(
			{ organizationId: file.organizationId, workspaceId: file.workspaceId },
			{
				op: "history",
				outputId: file.outputId,
				options: {
					limit: REVISIONS_PER_FILE,
					...(Number.isFinite(before) ? { beforeRevision: before } : {}),
				},
			},
		);
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "output_body_sweep.store_unavailable",
				outputId: file.outputId,
				error: String(error),
			}),
		);
	}
	const more = history?.length === REVISIONS_PER_FILE;
	const lowest = more ? history!.at(-1)!.revision : 0;
	const items: SweepItem[] = (history ?? []).map((stored) => {
		const row = indexed.get(stored.id);
		indexed.delete(stored.id);
		return { file, revision: stored.revision, stored, indexed: row };
	});
	for (const row of indexed.values())
		if (row.revision >= lowest)
			items.push({
				file,
				revision: row.revision,
				indexed: row,
				...(history ? {} : { unavailable: true as const }),
			});
	return { items: items.sort((a, b) => b.revision - a.revision), more };
}

/** The next revisions to look at, in cursor order. */
async function readPage(
	input: ProductionReportRunInput,
	runtime: Pick<WorkspaceOutputRuntime, "outputQuery">,
	cursor: Cursor | null,
): Promise<{ items: SweepItem[]; last: boolean }> {
	const { db } = input.context;
	const files = (
		await listSweepFiles(db, {
			from: cursor ?? undefined,
			limit: FILES_PER_PAGE,
		})
	).filter(
		(file) =>
			!cursor ||
			file.workspaceId !== cursor.workspaceId ||
			file.outputId !== cursor.outputId ||
			file.organizationId >= cursor.organizationId,
	);
	const rows = await listSweepIndexRows(db, files);
	const items: SweepItem[] = [];
	for (let at = 0; at < files.length; at += STORE_CONCURRENCY) {
		const read = await Promise.all(
			files
				.slice(at, at + STORE_CONCURRENCY)
				.map((file) =>
					readFile(
						runtime,
						file,
						rows,
						cursor && sameFile(file, cursor)
							? cursor.before
							: Number.POSITIVE_INFINITY,
					),
				),
		);
		for (const file of read) {
			items.push(...file.items);
			// The rest of a long history comes before the next file.
			if (file.more) return { items, last: false };
		}
	}
	return { items, last: files.length < FILES_PER_PAGE };
}

function nextBatch(items: readonly SweepItem[], start: number): SweepItem[] {
	const batch: SweepItem[] = [];
	let bytes = 0;
	for (const item of items.slice(start, start + BATCH_REVISIONS)) {
		bytes += item.stored?.contentBytes ?? 0;
		if (batch.length && bytes > BATCH_BYTES) break;
		batch.push(item);
	}
	return batch;
}

interface SweepResult {
	kind: string;
	result: string;
	bytes: number;
	sha256?: string;
	/** The index names another body than the workspace store does. */
	indexDiffers?: boolean;
	notIndexed?: boolean;
	/** Of an inline sheet; null when its workbook cannot be read. */
	flatCopy?: ReturnType<typeof flatCopyCells> | null;
	failed?: boolean;
}

async function sweepRevision(
	input: ProductionReportRunInput,
	runtime: Pick<WorkspaceOutputRuntime, "outputQuery">,
	item: SweepItem,
	rewrite: boolean,
): Promise<SweepResult> {
	const { file, stored, indexed } = item;
	if (!stored)
		return {
			kind: "unknown",
			// A deleted file keeps its index rows; nobody can open its body.
			result: item.unavailable ? "store_unavailable" : "only_in_index",
			bytes: 0,
			failed: item.unavailable,
		};
	const bucket = input.context.env.R2_BUCKET;
	const found = {
		kind: "unknown",
		bytes: stored.contentBytes ?? 0,
		sha256: stored.contentSha256 ?? undefined,
		notIndexed: !indexed,
		indexDiffers:
			indexed !== undefined && indexed.contentSha256 !== stored.contentSha256,
	};
	let body: string;
	try {
		({ content: body } = await readOutputRevisionStorage(
			{ ...stored, content: "" },
			bucket,
		));
	} catch (error) {
		return { ...found, ...failure(item, "unreadable", error) };
	}
	const value = parseBody(body);
	found.kind = value?.sheetBlocks
		? "sheet"
		: typeof value?.kind === "string"
			? value.kind.slice(0, 40)
			: "unknown";
	const shape = outputBodyShape(body);
	const shown: Omit<SweepResult, "result"> = { ...found };
	if (shape === "inline_sheet")
		try {
			shown.flatCopy = flatCopyCells(value as unknown as Sheet);
		} catch {
			shown.flatCopy = null;
		}
	if (!rewrite) return { ...shown, result: shape };
	try {
		let address = {
			bodyR2Key: stored.bodyR2Key!,
			contentSha256: stored.contentSha256!,
			contentBytes: stored.contentBytes ?? 0,
		};
		if (isOld(shape)) {
			const next = await storeCurrentOutputBody(
				bucket,
				file.organizationId,
				body,
			);
			address = {
				bodyR2Key: next.bodyR2Key,
				contentSha256: next.contentSha256,
				contentBytes: next.contentBytes,
			};
			const moved = await runtime.outputQuery(
				{ organizationId: file.organizationId, workspaceId: file.workspaceId },
				{
					op: "rebody",
					revisionId: stored.id,
					previousSha256: stored.contentSha256!,
					...address,
				},
			);
			// Someone opened it in between and its read rewrote it: read it again.
			if (!moved)
				return { ...found, result: "changed_meanwhile", failed: true };
			// The old body stays stored; this line is how to point back at it.
			console.info(
				JSON.stringify({
					event: "output_body_sweep.rewritten",
					revisionId: stored.id,
					workspaceId: file.workspaceId,
					shape,
					previousSha256: stored.contentSha256,
					contentSha256: address.contentSha256,
				}),
			);
		}
		if (indexed && indexed.contentSha256 !== address.contentSha256)
			await readdressSweepIndexRow(input.context.db, indexed, address);
		return {
			...shown,
			result: isOld(shape) ? `rewritten: ${shape}` : shape,
		};
	} catch (error) {
		return { ...found, ...failure(item, `not_rewritten: ${shape}`, error) };
	}
}

function failure(item: SweepItem, result: string, error: unknown) {
	console.warn(
		JSON.stringify({
			event: "output_body_sweep.failed",
			outputId: item.file.outputId,
			revision: item.revision,
			result,
			error: String(error),
		}),
	);
	return { result, failed: true };
}

export async function runOutputBodySweep(
	input: ProductionReportRunInput,
	options: { rewrite: boolean },
): Promise<ProductionReportRun> {
	const { db, env } = input.context;
	const runtime = env.WORKSPACE_RUNTIME as unknown as Pick<
		WorkspaceOutputRuntime,
		"outputQuery"
	>;
	const inventory = input.cursor ? null : await countSweepIndex(db);
	const totals = new Map<
		string,
		{ kind: string; result: string; revisions: number; bytes: number }
	>();
	const bodies = new Map<string, Set<string>>();
	const failures: ProductionReportRow[] = [];
	const flatCopies: ProductionReportRow[] = [];
	const page = {
		revisions: 0,
		oldShapes: 0,
		failed: 0,
		indexNamesAnotherBody: 0,
		notInIndex: 0,
	};
	/** Inline sheets whose flat copy shows other cells than their workbook. */
	const flat = {
		sheets: 0,
		currentRevisions: 0,
		cells: 0,
		formulas: 0,
		sameText: 0,
		emptyInFlat: 0,
		emptyInWorkbook: 0,
		otherLabels: 0,
		unreadableWorkbooks: 0,
	};
	let cursor = input.cursor ?? null;
	let done = false;
	let slowestMs = BATCH_RESERVE_MS;
	const timeLeft = () => input.deadline - Date.now() > slowestMs;
	while (!done && (page.revisions === 0 || timeLeft())) {
		const listed = Date.now();
		const { items, last } = await readPage(
			input,
			runtime,
			cursor ? decodeCursor(cursor) : null,
		);
		slowestMs = Math.max(slowestMs, Date.now() - listed);
		let at = 0;
		while (at < items.length && (page.revisions === 0 || timeLeft())) {
			const started = Date.now();
			const batch = nextBatch(items, at);
			const results = await Promise.all(
				batch.map((item) =>
					sweepRevision(input, runtime, item, options.rewrite),
				),
			);
			for (const [index, result] of results.entries()) {
				const item = batch[index]!;
				const key = `${result.kind}: ${result.result}`;
				const total = totals.get(key) ?? {
					kind: result.kind,
					result: result.result,
					revisions: 0,
					bytes: 0,
				};
				total.revisions++;
				total.bytes += result.bytes;
				totals.set(key, total);
				if (result.sha256)
					bodies.set(
						key,
						(bodies.get(key) ?? new Set()).add(
							`${item.file.organizationId}:${result.sha256}`,
						),
					);
				page.revisions++;
				if (isOld(result.result as BodyShape)) page.oldShapes++;
				if (result.indexDiffers) page.indexNamesAnotherBody++;
				if (result.notIndexed) page.notInIndex++;
				const copy = result.flatCopy;
				if (copy === null) flat.unreadableWorkbooks++;
				else if (copy && (copy.differ || copy.labels)) {
					flat.sheets++;
					if (item.indexed?.isCurrent) flat.currentRevisions++;
					// The digest finds the original body again after a rewrite.
					if (flatCopies.length < LISTED_FLAT_COPIES)
						flatCopies.push({
							check: "flat_copy",
							outputId: item.file.outputId,
							revision: item.revision,
							current: Boolean(item.indexed?.isCurrent),
							cells: copy.differ,
							sameText: copy.sameText,
							emptyInFlat: copy.emptyInFlat,
							emptyInWorkbook: copy.emptyInWorkbook,
							sha256: result.sha256 ?? null,
						});
					flat.cells += copy.differ;
					flat.formulas += copy.formulas;
					flat.sameText += copy.sameText;
					flat.emptyInFlat += copy.emptyInFlat;
					flat.emptyInWorkbook += copy.emptyInWorkbook;
					flat.otherLabels += copy.labels;
				}
				if (!result.failed) continue;
				page.failed++;
				if (failures.length < LISTED_FAILURES)
					failures.push({
						check: "failed",
						outputId: item.file.outputId,
						revision: item.revision,
						result: result.result,
					});
			}
			at += batch.length;
			cursor = encodeCursor(batch.at(-1)!);
			slowestMs = Math.max(slowestMs, Date.now() - started);
		}
		done = last && at === items.length;
		if (!items.length && !last)
			throw new Error("Output body sweep page made no progress");
	}
	return {
		rows: [
			...(inventory
				? [
						{
							check: "index",
							files: inventory.files,
							revisions: inventory.revisions,
						},
					]
				: []),
			{ check: "page", ...page },
			...(flat.sheets || flat.unreadableWorkbooks
				? [{ check: "flat_copy_differs", ...flat }]
				: []),
			...[...totals]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, total]) => ({
					check: "bodies",
					...total,
					distinctOnPage: bodies.get(key)?.size ?? 0,
				})),
			...failures,
			...flatCopies,
		],
		complete: done && page.failed === 0,
		nextCursor: done ? null : cursor,
		store: "postgres",
	};
}
