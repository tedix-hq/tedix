import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { SheetChunk } from "./sheet-block-manifest";

export interface SheetBlockBucket {
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
	put(key: string, value: ArrayBuffer): Promise<unknown>;
}

function blockKey(organizationId: string, digest: string) {
	if (
		!organizationId ||
		/[/\\\u0000-\u001f]/.test(organizationId) ||
		!/^[a-f0-9]{64}$/.test(digest)
	)
		throw new Error("Invalid sheet block address");
	return `os-sheet-blocks/v2/${organizationId}/${digest}.gz`;
}

export async function rowBytes(
	row: readonly unknown[],
	columns: string[],
	rich: boolean,
) {
	const cells = row
		.slice(0, columns.length)
		.map((cell, index) => [columns[index]!, cell] as const);
	const bytes = new TextEncoder().encode(
		JSON.stringify({
			cells: Object.fromEntries(cells.sort(([a], [b]) => a.localeCompare(b))),
			overflow: row.slice(columns.length),
		}),
	);
	const contentBytes = new TextEncoder().encode(JSON.stringify(row)).byteLength;
	const projectionBytes = rich
		? new TextEncoder().encode(
				JSON.stringify(
					columns.map(
						(_, index) =>
							(row[index] as { value?: JsonValue } | null)?.value ?? null,
					),
				),
			).byteLength
		: undefined;
	return {
		bytes,
		digest: await sha256Hex(bytes),
		contentBytes,
		...(rich ? { projectionBytes } : {}),
	};
}

export async function putChunk(
	bucket: SheetBlockBucket,
	organizationId: string,
	raws: string[],
	start: number,
	known: Set<string>,
): Promise<SheetChunk> {
	const bytes = new TextEncoder().encode(`[${raws.join(",")}]`);
	const digest = await sha256Hex(bytes);
	if (!known.has(digest)) {
		const started = performance.now();
		await bucket.put(
			blockKey(organizationId, digest),
			await new Response(
				new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
			).arrayBuffer(),
		);
		known.add(digest);
		console.info({
			event: "os_sheet_chunk_written",
			key: blockKey(organizationId, digest),
			rows: raws.length,
			bytes: bytes.byteLength,
			writeMs: Math.round(performance.now() - started),
		});
	}
	return { digest, bytes: bytes.byteLength, start, count: raws.length };
}

type StoredRow = { cells: Record<string, JsonValue>; overflow: JsonValue[] };

export async function readChunk(
	bucket: SheetBlockBucket,
	organizationId: string,
	ref: SheetChunk,
): Promise<StoredRow[]> {
	const object = await bucket.get(blockKey(organizationId, ref.digest));
	if (!object) throw new Error("Sheet chunk is missing");
	const bytes = await new Response(
		new Blob([await object.arrayBuffer()])
			.stream()
			.pipeThrough(new DecompressionStream("gzip")),
	).arrayBuffer();
	if (bytes.byteLength !== ref.bytes || (await sha256Hex(bytes)) !== ref.digest)
		throw new Error("Sheet chunk integrity mismatch");
	const rows = JSON.parse(
		new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
	) as StoredRow[];
	if (!Array.isArray(rows) || rows.length !== ref.count)
		throw new Error("Sheet chunk row count mismatch");
	return rows;
}

export function decodeRow(block: StoredRow, columns: string[]) {
	const row = columns.map((id) =>
		Object.hasOwn(block.cells, id) ? block.cells[id] : undefined,
	);
	while (row.length && row.at(-1) === undefined) row.pop();
	return [...row.map((cell) => cell ?? null), ...block.overflow];
}
