import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { DataResidencyApp } from "./data-residency-app";

it.each([
	{
		mode: "unrestricted" as const,
		label: "Unrestricted",
		providers: "Azure OpenAI, openai",
		allowedProviders: ["azure-openai", "openai"],
	},
	{
		mode: "eu" as const,
		label: "EU only",
		providers: "Azure OpenAI",
		allowedProviders: ["azure-openai"],
	},
])(
	"shows $label and its provider restriction",
	({ mode, label, providers, ...policy }) => {
		const client = new QueryClient();
		client.setQueryData(
			osQuery.organizations.getDataResidency.queryOptions({
				input: { includeAllowedProviders: true },
			}).queryKey,
			{ mode, revision: 1, updatedAt: null, updatedBy: null, ...policy },
		);
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<DataResidencyApp />
			</QueryClientProvider>,
		);
		expect(html).toContain(label);
		expect(html).toContain(providers);
	},
);
