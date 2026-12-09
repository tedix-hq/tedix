import { modelCatalogEntry } from "@tedix/api-contract/test/model-catalog";
import { describe, expect, it } from "vite-plus/test";
import {
	applyChatModelPreferences,
	OrganizationChatModelPreferencesSchema,
} from "./model-catalog-preferences";

describe("chat model preferences", () => {
	it("refuses a hidden default", () => {
		expect(
			OrganizationChatModelPreferencesSchema.safeParse({
				hiddenRefs: ["azure-openai/a"],
				order: [],
				defaultRef: "azure-openai/a",
			}).success,
		).toBe(false);
	});

	it("puts ordered refs first and ignores refs the catalog dropped", () => {
		const entries = ["a", "b", "c"].map((id) =>
			modelCatalogEntry(`azure-openai/${id}`),
		);
		const out = applyChatModelPreferences(entries, {
			hiddenRefs: ["azure-openai/b"],
			order: ["azure-openai/gone", "azure-openai/c"],
		});
		expect(out.map((entry) => entry.ref)).toEqual([
			"azure-openai/c",
			"azure-openai/a",
			"azure-openai/b",
		]);
		expect(out.find((entry) => entry.ref === "azure-openai/b")?.hidden).toBe(
			true,
		);
	});
});
