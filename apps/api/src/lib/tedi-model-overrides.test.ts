import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import { expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import { getRuntimeProfileById } from "@tedix/db/queries/control-plane/definitions";
import { tediChatTurnModel } from "./tedi-model-overrides";

vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getRuntimeProfileById: vi.fn(),
}));

const catalog = ["azure-openai/gpt-6.1-sol", "azure-openai/gpt-6-luna"].map(
	(ref) => modelCatalogEntry(ref),
);
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getModelCatalogConfig: async () => modelCatalogConfig(catalog),
}));

it("does not borrow another organization's profile model or generation", async () => {
	vi.mocked(getRuntimeProfileById).mockResolvedValue({
		id: "profile-example",
		organizationId: "org-other",
		config: {
			modelPolicy: {
				chatModelRef: "azure-openai/gpt-6-luna",
				generation: { chat: { reasoningEffort: "high" } },
			},
		},
	} as never);
	expect(
		await tediChatTurnModel({} as DbClient, {
			organizationId: "org-example",
			runtimeProfileId: "profile-example",
			runtimeOverrides: {},
		}),
	).toBeNull();
});
