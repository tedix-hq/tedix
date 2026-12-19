import { assemblyKey, rememberSheet } from "./sheet-block-cache";
import {
	putChunk,
	rowBytes,
	type SheetBlockBucket,
} from "./sheet-block-chunks";
import {
	sheetTables,
	type Sheet,
	type SheetBlockLayout,
	type SheetBlockManifest,
	type SheetChunk,
	type SheetRowMetadata,
} from "./sheet-block-manifest";

const CHUNK_ROWS = 1_000;

function columnIds(
	content: Sheet,
	table: ReturnType<typeof sheetTables>[number],
	previous?: SheetBlockLayout["tables"][number],
	previousContent?: Sheet,
) {
	if (content.workbook)
		return (table.columns as { id: string }[]).map((column) => column.id);
	const old = previousContent?.columns ?? [];
	const used = new Set<string>();
	const matches = (table.columns as string[]).map((label) => {
		const match = old.findIndex(
			(value, position) =>
				value === label && !used.has(previous?.columns[position] ?? ""),
		);
		const id = match >= 0 ? previous?.columns[match] : undefined;
		if (id) used.add(id);
		return id;
	});
	return matches.map((match, index) => {
		const oldId = previous?.columns[index];
		const id =
			match ??
			(oldId && !used.has(oldId)
				? oldId
				: previous
					? crypto.randomUUID()
					: `column:${index}`);
		used.add(id);
		return id;
	});
}

/** Whole-content writers share unchanged chunks, including restores and imports. */
export async function storeSheetBlocks(
	bucket: SheetBlockBucket,
	organizationId: string,
	content: Sheet,
	previous?: SheetBlockLayout,
): Promise<SheetBlockManifest> {
	const skeleton = structuredClone(content);
	skeleton.rows = [];
	if (skeleton.workbook)
		for (const sheet of skeleton.workbook.sheets) sheet.rows = [];
	const result: SheetBlockManifest = {
		sheetBlocks: 2,
		content: skeleton,
		tables: [],
	};
	for (const table of sheetTables(content)) {
		const old = previous?.tables.find((value) => value.id === table.id);
		const columns = columnIds(content, table, old, previous?.content);
		const encoded = await Promise.all(
			table.rows.map((row) =>
				rowBytes(row, columns, Boolean(content.workbook)),
			),
		);
		const used = new Set<string>();
		const byDigest = new Map<string, SheetRowMetadata[]>();
		for (const row of old?.rows.toReversed() ?? []) {
			const matching = byDigest.get(row.digest) ?? [];
			matching.push(row);
			byDigest.set(row.digest, matching);
		}
		const matches = encoded.map(({ digest }) => {
			const same = byDigest.get(digest)?.pop();
			if (same) used.add(same.id);
			return same;
		});
		const rows = encoded.map(
			({ bytes, digest, contentBytes, projectionBytes }, index) => {
				const same = matches[index];
				const atIndex = old?.rows[index];
				const id =
					same?.id ??
					(atIndex && !used.has(atIndex.id)
						? atIndex.id
						: old
							? crypto.randomUUID()
							: `row:${index}`);
				used.add(id);
				return {
					id,
					digest,
					bytes: bytes.byteLength,
					contentBytes,
					...(projectionBytes === undefined ? {} : { projectionBytes }),
				};
			},
		);
		const known = new Set(old?.chunks?.map((chunk) => chunk.digest));
		const chunks: SheetChunk[] = [];
		for (let start = 0; start < encoded.length; start += CHUNK_ROWS)
			chunks.push(
				await putChunk(
					bucket,
					organizationId,
					encoded
						.slice(start, start + CHUNK_ROWS)
						.map(({ bytes }) => new TextDecoder().decode(bytes)),
					start,
					known,
				),
			);
		result.tables.push({ id: table.id, columns, rows, chunks });
	}
	rememberSheet(bucket, assemblyKey(organizationId, result), content);
	return result;
}
