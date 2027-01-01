import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { projectSheet } from "@tedix/api-contract/utils/output-merge";
import { assemblyKey, cachedSheet, rememberSheet } from "./sheet-block-cache";
import {
	decodeRow,
	putChunk,
	readChunk,
	rowBytes,
	type SheetBlockBucket,
} from "./sheet-block-chunks";
import {
	sheetTables,
	type Sheet,
	type SheetBlockManifest,
} from "./sheet-block-manifest";

/** Reads only the chunk containing the requested row. */
export async function readSheetBlockRow(
	bucket: SheetBlockBucket,
	organizationId: string,
	manifest: SheetBlockManifest,
	tableId: string,
	row: number,
) {
	const table = manifest.tables.find(({ id }) => id === tableId);
	const chunk = table?.chunks.find(
		({ start, count }) => row >= start && row < start + count,
	);
	if (!table || !chunk) return [];
	const blocks = await readChunk(bucket, organizationId, chunk);
	return decodeRow(blocks[row - chunk.start]!, table.columns);
}

/** A selection leaves other rows empty, for applying a cell patch without fetching them. */
export async function readSheetBlocks(
	bucket: SheetBlockBucket,
	organizationId: string,
	manifest: SheetBlockManifest,
	selection?: ReadonlyMap<string, ReadonlySet<number>>,
): Promise<Sheet> {
	const started = performance.now();
	const readId = crypto.randomUUID();
	let blockGets = 0;
	let cache = "blocks";
	console.info({
		event: "os_sheet_blocks_read_start",
		readId,
		selected: Boolean(selection),
	});
	const report = () =>
		console.info({
			event: "os_sheet_blocks_read",
			readId,
			cache,
			blockGets,
			readMs: Math.round(performance.now() - started),
		});
	const key = assemblyKey(organizationId, manifest);
	const cached = cachedSheet(bucket, key);
	if (cached) {
		if (selection) {
			for (const table of sheetTables(cached)) {
				const selected = selection.get(table.id);
				for (let index = 0; index < table.rows.length; index++)
					if (!selected?.has(index)) table.rows[index] = [];
			}
			if (cached.workbook) Object.assign(cached, projectSheet(cached.workbook));
		}
		cache = "memory";
		report();
		return cached;
	}
	const content = structuredClone(manifest.content);
	for (const table of manifest.tables) {
		const target = sheetTables(content).find((value) => value.id === table.id);
		if (!target) throw new Error("Sheet block table is missing");
		const rows: JsonValue[][] = Array.from(
			{ length: table.rows.length },
			() => [],
		);
		const selected = selection?.get(table.id);
		const chunks = table.chunks.filter(
			(chunk) =>
				!selection ||
				Array.from(
					{ length: chunk.count },
					(_, offset) => chunk.start + offset,
				).some((index) => selected?.has(index)),
		);
		// Bound R2 concurrency even for imports much larger than the fixture.
		for (let start = 0; start < chunks.length; start += 32)
			await Promise.all(
				chunks.slice(start, start + 32).map(async (chunk) => {
					blockGets++;
					const blocks = await readChunk(bucket, organizationId, chunk);
					for (const [offset, block] of blocks.entries()) {
						const index = chunk.start + offset;
						if (!selection || selected?.has(index))
							rows[index] = decodeRow(block, table.columns);
					}
				}),
			);
		if (content.workbook)
			content.workbook.sheets.find((sheet) => sheet.id === table.id)!.rows =
				rows as OsWorkbookSheet["rows"];
		else content.rows = rows as Sheet["rows"];
	}
	if (content.workbook) Object.assign(content, projectSheet(content.workbook));
	if (!selection) rememberSheet(bucket, key, content);

	report();
	return content;
}

/** Read and replace affected chunks without assembling or writing the whole sheet. */
export async function updateSheetBlocks(
	bucket: SheetBlockBucket,
	organizationId: string,
	previous: SheetBlockManifest,
	content: Sheet,
	selection: ReadonlyMap<string, ReadonlySet<number>>,
): Promise<SheetBlockManifest> {
	const result = structuredClone(previous);
	for (const table of result.tables) {
		const rows = sheetTables(content).find(
			(value) => value.id === table.id,
		)!.rows;
		const changed = new Map<number, string>();
		for (const index of selection.get(table.id) ?? []) {
			const { bytes, digest, contentBytes, projectionBytes } = await rowBytes(
				rows[index]!,
				table.columns,
				Boolean(content.workbook),
			);
			const old = table.rows[index]!;
			if (digest === old.digest) continue;
			changed.set(index, new TextDecoder().decode(bytes));
			table.rows[index] = {
				id: old.id,
				digest,
				bytes: bytes.byteLength,
				contentBytes,
				...(projectionBytes === undefined ? {} : { projectionBytes }),
			};
		}
		const known = new Set(table.chunks.map((chunk) => chunk.digest));
		for (const [position, chunk] of table.chunks.entries()) {
			if (
				![...changed.keys()].some(
					(index) => index >= chunk.start && index < chunk.start + chunk.count,
				)
			)
				continue;
			const blocks = await readChunk(bucket, organizationId, chunk);
			const raws = blocks.map(
				(block, offset) =>
					changed.get(chunk.start + offset) ?? JSON.stringify(block),
			);
			table.chunks[position] = await putChunk(
				bucket,
				organizationId,
				raws,
				chunk.start,
				known,
			);
		}
	}
	return result;
}
