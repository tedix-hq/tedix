import { describe, expect, it, vi } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { modelCatalogEntry } from "@tedix/api-contract/test/model-catalog";
import { modelCatalogQueryOptions } from "@/lib/os-query-options";
import {
	moveWithinProvider,
	OrganizationChatModelsSection,
} from "./organization-chat-models-section";
vi.mock("@/lib/api", () => ({
	osApi: {
		organizations: { update: vi.fn() },
		modelCatalog: { list: vi.fn() },
	},
}));

const model = (ref: string, label: string, extra = {}) => ({
	...modelCatalogEntry(ref, { label }),
	allowed: true,
	selectable: true,
	checks: [],
	deniedBy: null,
	...extra,
});

describe("chat models section", () => {
	it("moves a model past other providers' rows", () => {
		const list = [
			{ ref: "azure-openai/a", provider: "azure-openai" },
			{ ref: "cloudflare/x", provider: "cloudflare" },
			{ ref: "azure-openai/b", provider: "azure-openai" },
		];
		expect(moveWithinProvider(list, "azure-openai/b", -1)).toEqual([
			"azure-openai/b",
			"cloudflare/x",
			"azure-openai/a",
		]);
		expect(moveWithinProvider(list, "azure-openai/a", -1)).toEqual(
			list.map((m) => m.ref),
		);
	});

	it("lists models by provider, shows hidden ones off and the plain denial reason", () => {
		const client = new QueryClient();
		client.setQueryData(modelCatalogQueryOptions().queryKey, {
			models: [
				model("azure-openai/a", "Model A"),
				model("azure-openai/b", "Model B", {
					selectable: false,
					hiddenByOrganization: true,
				}),
				model("cloudflare/auto", "Auto", {
					allowed: false,
					deniedBy: { detail: "Your plan does not include this model." },
				}),
			],
			selections: [],
			routing: {
				slot: "chat",
				modelRef: null,
				selectedBy: null,
				detail: "Fixture",
				allowed: null,
				selectable: null,
				deniedBy: null,
			},
			wiredProviders: [],
		});
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<OrganizationChatModelsSection
					organizationId="org"
					initialPreferences={null}
				/>
			</QueryClientProvider>,
		);
		expect(html).toContain("Azure OpenAI");
		expect(html).toContain("Show Model B");
		expect(html).toContain("Your plan does not include this model.");
		expect(html).toContain("Default chat model");
	});
});
