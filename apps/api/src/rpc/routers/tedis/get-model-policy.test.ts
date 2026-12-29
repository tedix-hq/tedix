import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import type { BaseContext } from "../../orpc";
const records = vi.hoisted(() => ({
	profile: vi.fn(),
	organizationDefault: null as string | null,
	overrides: {} as Record<string, unknown>,
}));
vi.mock("@tedix/db/queries/model-catalog", () => ({
	getOrganizationChatModelPreferences: async () => ({
		hiddenRefs: [],
		order: [],
		defaultRef: records.organizationDefault,
	}),
	getModelCatalogConfig: async () =>
		modelCatalogConfig([
			modelCatalogEntry("cloudflare/auto"),
			modelCatalogEntry("azure-openai/sample-model"),
			modelCatalogEntry("azure-openai/gpt-6.1-terra"),
		]),
}));
vi.mock("@tedix/db/queries/control-plane/definitions", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getRuntimeProfileById: records.profile,
}));
vi.mock("./helpers", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requireTediAccess: async () => ({
		id: "11111111-1111-4111-8111-111111111111",
		organizationId: "org-caller",
		runtimeProfileId: "profile-example",
		runtimeOverrides: records.overrides,
	}),
}));
import { getModelPolicy } from "./config";
const context = {
	authType: "user",
	db: {},
	env: {},
	headers: new Headers(),
	organizationId: "org-caller",
	user: { sub: "caller", permissions: ["tedis:read", "apps:read"], roles: [] },
} as unknown as BaseContext;
const client = createRouterClient({ read: getModelPolicy }, { context });
describe("runtime profile model ownership", () => {
	it("keeps an unpinned schedule on the organization's choice even when it is gone", async () => {
		const gone = "gateway/team/example-model";
		records.profile.mockResolvedValue(null);
		records.organizationDefault = gone;
		try {
			expect(
				await client.read({ tediId: "11111111-1111-4111-8111-111111111111" }),
			).toMatchObject({
				cronModelRef: gone,
				chatModelRef: "azure-openai/gpt-6.1-terra",
			});
		} finally {
			records.organizationDefault = null;
		}
	});

	it("keeps a tedi on its own gateway's model when that model is gone", async () => {
		const gone = "gateway/team/example-model";
		records.profile.mockResolvedValue(null);
		records.overrides = {
			agents: { defaults: { model: { primary: gone } } },
		};
		try {
			expect(
				await client.read({ tediId: "11111111-1111-4111-8111-111111111111" }),
			).toEqual({
				chatModelRef: gone,
				cronModelRef: gone,
				observerModelRef: gone,
			});
		} finally {
			records.overrides = {};
		}
	});

	it.each([undefined, "cloudflare/auto"])(
		"uses the default only for an unchosen model (%s)",
		async (chosen) => {
			records.profile.mockResolvedValue(
				chosen
					? {
							organizationId: "org-caller",
							config: {
								modelPolicy: {
									chatModelRef: chosen,
									cronModelRef: chosen,
									observerModelRef: chosen,
								},
							},
						}
					: null,
			);
			const policy = await client.read({
				tediId: "11111111-1111-4111-8111-111111111111",
			});
			expect(policy).toEqual({
				chatModelRef: chosen ?? "azure-openai/gpt-6.1-terra",
				cronModelRef: chosen ?? "azure-openai/gpt-6.1-terra",
				observerModelRef: chosen ?? "azure-openai/gpt-6.1-terra",
			});
		},
	);

	it.each([null, "org-caller", "org-other"])(
		"reads profile model/generation only for owner %s",
		async (owner) => {
			records.profile.mockResolvedValue({
				organizationId: owner,
				config: {
					modelPolicy: {
						chatModelRef: "azure-openai/sample-model",
						cronModelRef: "azure-openai/sample-model",
						synthesisModelRef: "azure-openai/sample-model",
						generation: { chat: { maxOutputTokens: 2048 } },
					},
				},
			});
			const policy = await client.read({
				tediId: "11111111-1111-4111-8111-111111111111",
			});
			expect(policy.chatModelRef).toBe(
				owner === "org-other"
					? "azure-openai/gpt-6.1-terra"
					: "azure-openai/sample-model",
			);
			expect(policy.generation).toEqual(
				owner === "org-other" ? undefined : { chat: { maxOutputTokens: 2048 } },
			);
			expect(policy.synthesisModelRef).toBe(
				owner === "org-other" ? undefined : "azure-openai/sample-model",
			);
		},
	);
});
