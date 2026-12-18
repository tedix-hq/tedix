import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { expect, it } from "vite-plus/test";
import { freeSlot, remapManifestSlots } from "./create-app-slots";

it("remaps manifest grants and nested slot settings without renaming columns", () => {
	const manifest: OsGadgetManifest = {
		entry: "example-app",
		capabilities: [],
		resourceGrants: [{ slot: "sales", operations: ["outputs.read"] }],
		config: {
			version: 1,
			settings: {
				sources: [{ sheetSlot: "sales", column: "sales" }],
				slot: "sales",
				otherSlot: "customers",
			},
		},
	};

	expect(remapManifestSlots(manifest, new Map([["sales", "sales_2"]]))).toEqual(
		{
			...manifest,
			resourceGrants: [{ slot: "sales_2", operations: ["outputs.read"] }],
			config: {
				version: 1,
				settings: {
					sources: [{ sheetSlot: "sales_2", column: "sales" }],
					slot: "sales_2",
					otherSlot: "customers",
				},
			},
		},
	);
	expect(manifest.config?.settings).toMatchObject({ slot: "sales" });
});

it("skips reserved slot names without exceeding the slot length limit", () => {
	const preferred = "a".repeat(120);
	const prefix = preferred.slice(0, 118);
	expect(freeSlot(preferred, new Set([preferred, `${prefix}_2`]))).toBe(
		`${prefix}_3`,
	);
});
