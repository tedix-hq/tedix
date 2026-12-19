import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";

export type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;

export interface SheetRowMetadata {
	id: string;
	digest: string;
	bytes: number;
	contentBytes: number;
	projectionBytes?: number;
}

export interface SheetChunk {
	digest: string;
	bytes: number;
	start: number;
	count: number;
}

interface SheetBlockTable {
	id: string;
	columns: string[];
	rows: SheetRowMetadata[];
	chunks: SheetChunk[];
}

export interface SheetBlockManifest {
	sheetBlocks: 2;
	content: Sheet;
	tables: SheetBlockTable[];
}

export interface SheetBlockLayout {
	content: Sheet;
	tables: (Omit<SheetBlockTable, "chunks"> & { chunks?: SheetChunk[] })[];
}

export function sheetTables(content: Sheet) {
	return content.workbook
		? content.workbook.sheets
		: [{ id: "flat", columns: content.columns, rows: content.rows }];
}

/** Only chunk manifests enter the active read and edit paths. */
export function sheetBlockManifest(content: string): SheetBlockManifest | null {
	let value;
	try {
		value = JSON.parse(content);
	} catch {
		return null;
	}
	return value?.sheetBlocks === 2 ? (value as SheetBlockManifest) : null;
}

/** Layout changes need a full comparison; cell changes need only differing blocks. */
export function changedSheetRows(
	base: SheetBlockManifest,
	current: SheetBlockManifest,
): Map<string, Set<number>> | null {
	if (
		JSON.stringify(base.content) !== JSON.stringify(current.content) ||
		base.tables.length !== current.tables.length
	)
		return null;
	const changed = new Map<string, Set<number>>();
	for (const [index, table] of base.tables.entries()) {
		const next = current.tables[index]!;
		if (
			table.id !== next.id ||
			JSON.stringify(table.columns) !== JSON.stringify(next.columns) ||
			table.rows.length !== next.rows.length
		)
			return null;
		const rows = new Set<number>();
		for (const [position, row] of table.rows.entries()) {
			if (row.id !== next.rows[position]!.id) return null;
			if (row.digest !== next.rows[position]!.digest) rows.add(position);
		}
		changed.set(table.id, rows);
	}
	return changed;
}

/** Size of the public sheet JSON, independent of storage-key and identity overhead. */
export function sheetContentBytes(manifest: SheetBlockManifest): number {
	let bytes = new TextEncoder().encode(
		JSON.stringify(manifest.content),
	).byteLength;
	for (const table of manifest.tables) {
		bytes +=
			table.rows.reduce((sum, row) => sum + row.contentBytes, 0) +
			Math.max(0, table.rows.length - 1);
		if (table.id === manifest.content.workbook?.activeSheetId)
			bytes +=
				table.rows.reduce((sum, row) => sum + row.projectionBytes!, 0) +
				Math.max(0, table.rows.length - 1);
	}
	return bytes;
}
