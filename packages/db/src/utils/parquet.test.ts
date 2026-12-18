import { describe, expect, it } from "vite-plus/test";
import { decodeParquet } from "./parquet";
import { encodeParquet } from "./parquet-encode";
import type { ParquetColumnSpec } from "./parquet-schema";

describe("parquet codec", () => {
	it("round-trips flat tables with PAR1 magic, nulls, unicode, numbers, booleans and metadata", () => {
		const columns: ParquetColumnSpec[] = [
			{ name: "id", type: "string" },
			{ name: "organization_id", type: "string" },
			{ name: "timestamp", type: "int64" },
			{ name: "score", type: "double" },
			{ name: "ok", type: "boolean" },
			{ name: "metadata", type: "string" },
		];
		const rows = [
			{
				id: "row-1",
				organization_id: "org-a",
				timestamp: 1762000000,
				score: 0.75,
				ok: true,
				metadata: JSON.stringify({ note: "hello 🌍" }),
			},
			{
				id: "row-2",
				organization_id: "org-a",
				timestamp: -42,
				score: null,
				ok: false,
				metadata: null,
			},
			{
				id: "row-3",
				organization_id: "org-a",
				timestamp: 0,
				score: 3.14159,
				ok: null,
				metadata: "",
			},
		];
		const bytes = encodeParquet(columns, rows, {
			"tedix.table": "audit_events",
			"tedix.month": "2026-10",
		});

		expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("PAR1");
		expect(new TextDecoder().decode(bytes.subarray(bytes.byteLength - 4))).toBe(
			"PAR1",
		);

		const decoded = decodeParquet(bytes);
		expect(decoded.columns).toEqual(columns);
		expect(decoded.rows).toEqual(rows);
		expect(decoded.metadata).toEqual({
			"tedix.table": "audit_events",
			"tedix.month": "2026-10",
		});
	});

	it("rejects truncated or corrupted Parquet bytes", () => {
		expect(() => decodeParquet(new Uint8Array([1, 2, 3]))).toThrow("too short");
		expect(() => decodeParquet(new Uint8Array(16))).toThrow("bad magic");
		const valid = encodeParquet(
			[{ name: "id", type: "string" }],
			[{ id: "a" }],
		);
		const truncated = valid.subarray(0, valid.byteLength - 6);
		expect(() => decodeParquet(truncated)).toThrow();
	});
});
