import { describe, expect, it } from "vite-plus/test";
import type { OsAppDraftContent } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import { canonicalJsonText } from "@/lib/diff/canonical-json";
import { appDraftFileChanges } from "./app-runtime-drafts";

const manifest = { name: "Notes" } as unknown as OsGadgetManifest;
const draft = {
	manifest,
	files: {},
} as unknown as OsAppDraftContent;

describe("appDraftFileChanges", () => {
	it("lists the manifest as added when the base has none", () => {
		const changes = appDraftFileChanges({ files: {} }, draft);
		expect(changes).toEqual([
			{
				path: "manifest.json",
				kind: "added",
				before: "",
				after: canonicalJsonText(manifest),
			},
		]);
	});

	it("lists the manifest as changed when it differs from the base", () => {
		const base = {
			manifest: { name: "Old" } as unknown as OsGadgetManifest,
			files: {},
		};
		const changes = appDraftFileChanges(base, draft);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({
			path: "manifest.json",
			kind: "changed",
		});
	});

	it("omits the manifest when it is unchanged", () => {
		const base = { manifest, files: {} };
		expect(appDraftFileChanges(base, draft)).toEqual([]);
	});
});
