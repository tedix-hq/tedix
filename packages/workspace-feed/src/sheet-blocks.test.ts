import { describe, expect, it, vi } from "vite-plus/test";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { storeSheetBlocks } from "./sheet-block-store";
import { readSheetBlocks, updateSheetBlocks } from "./sheet-blocks";

function bucket() {
	const objects = new Map<string, ArrayBuffer>();
	return {
		objects,
		put: vi.fn(async (key: string, bytes: ArrayBuffer) => {
			objects.set(key, bytes);
		}),
		get: vi.fn(async (key: string) => {
			const value = objects.get(key);
			return value ? { arrayBuffer: async () => value } : null;
		}),
	};
}
type Sheet = Extract<OsOutputContent, { kind: "sheet" }>;
const flat = (
	content: Omit<Sheet, "workbook"> & { workbook?: Sheet["workbook"] },
): Sheet => content as Sheet;

describe("sheet chunks", () => {
	it("rejects corrupt blocks instead of returning or overwriting a damaged row", async () => {
		const store = bucket();
		const manifest = await storeSheetBlocks(
			store,
			"org",
			flat({
				kind: "sheet",
				columns: ["A"],
				rows: [[1]],
			}),
		);
		await storeSheetBlocks(
			store,
			"org",
			flat({
				kind: "sheet",
				columns: ["A"],
				rows: [[2]],
			}),
		);
		const keys = [...store.objects.keys()];
		store.objects.set(keys[0]!, store.objects.get(keys[1]!)!);
		// A fresh bucket identity exercises cold reads rather than verified cached bytes.
		const cold = { get: store.get, put: store.put };
		await expect(readSheetBlocks(cold, "org", manifest)).rejects.toThrow(
			"integrity",
		);
		await expect(
			readSheetBlocks(cold, "org", manifest, new Map([["flat", new Set([0])]])),
		).rejects.toThrow("integrity");
	});

	it("does not return a new manifest when its chunk write fails", async () => {
		const store = bucket();
		const sheet = flat({ kind: "sheet", columns: ["A"], rows: [[1]] });
		const original = await storeSheetBlocks(store, "org", sheet);
		const failing = {
			get: store.get,
			put: async (key: string, bytes: ArrayBuffer) => {
				if (key.startsWith("os-sheet-blocks/"))
					throw new Error("R2 unavailable");
				return store.put(key, bytes);
			},
		};
		await expect(storeSheetBlocks(failing, "org", sheet)).rejects.toThrow(
			"R2 unavailable",
		);
		await expect(
			updateSheetBlocks(
				failing,
				"org",
				original,
				{ ...sheet, rows: [[2]] },
				new Map([["flat", new Set([0])]]),
			),
		).rejects.toThrow("R2 unavailable");
	});
});
