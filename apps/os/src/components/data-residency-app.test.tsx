import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { DataResidencyApp } from "./data-residency-app";

it.each([
	{
		mode: "unrestricted" as const,
		label: "Unrestricted",
		explanation:
			"This setting does not limit where providers can process model data.",
		providers:
			"Anthropic, Amazon Bedrock, Azure OpenAI, Google AI Studio, Local OpenAI-compatible provider, OpenAI, Organization gateway, TypeSafe, Cloudflare Workers AI, Future provider",
		allowedProviders: [
			"anthropic",
			"aws-bedrock",
			"azure-openai",
			"google-ai-studio",
			"local-openai",
			"openai",
			"tenant",
			"typesafe",
			"workers-ai",
			"future-provider",
		],
	},
	{
		mode: "eu" as const,
		label: "EU only",
		explanation:
			"Tedix only uses providers verified to process model data in the EU.",
		providers: "Azure OpenAI",
		allowedProviders: ["azure-openai"],
	},
])(
	"shows $label and its provider restriction",
	({ mode, label, explanation, providers, ...policy }) => {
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
		expect(html).toContain(explanation);
		expect(html).toContain("support channel");
		expect(html).not.toContain("organizations.setDataResidency");
	},
);
