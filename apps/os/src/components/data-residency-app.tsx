import { useQuery } from "@tanstack/react-query";
import type { DataResidencySettingsSchema } from "@tedix/api-contract/schemas/data-residency";
import type { infer as Infer } from "zod";
import { LoadError } from "@/components/kumo/alert";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { LoadingArea } from "@/components/loading-area";
import { sentenceCase } from "@/lib/format";
import { osQuery } from "@/lib/os-query-options";

const PROVIDER_LABELS = new Map([
	["anthropic", "Anthropic"],
	["aws-bedrock", "Amazon Bedrock"],
	["azure-openai", "Azure OpenAI"],
	["google-ai-studio", "Google AI Studio"],
	["local-openai", "Local OpenAI-compatible provider"],
	["openai", "OpenAI"],
	["tenant", "Organization gateway"],
	["typesafe", "TypeSafe"],
	["workers-ai", "Cloudflare Workers AI"],
]);

function allowedProvidersText({
	mode,
	allowedProviders,
}: Infer<typeof DataResidencySettingsSchema>) {
	if (!allowedProviders) return "Provider information is unavailable.";
	if (allowedProviders.length === 0)
		return mode === "eu"
			? "No verified EU providers are currently available."
			: "Tedix has no active providers listed for residency.";
	return allowedProviders
		.map(
			(provider) =>
				PROVIDER_LABELS.get(provider) ??
				sentenceCase(provider.replaceAll("-", " ")),
		)
		.join(", ");
}

export function DataResidencyApp() {
	const policy = useQuery(
		osQuery.organizations.getDataResidency.queryOptions({
			input: { includeAllowedProviders: true },
		}),
	);

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Data residency</SectionTitle>
					<SectionDescription>
						Where providers can process this organization’s model data.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{policy.isError ? (
				<LoadError
					title="Data residency could not be read"
					error={policy.error}
					onRetry={() => void policy.refetch()}
					retrying={policy.isFetching}
				/>
			) : policy.data ? (
				<>
					<dl className="grid gap-3">
						<div>
							<dt className="type-tedix-label font-medium">
								Model data residency
							</dt>
							<dd className="type-tedix-body">
								{policy.data.mode === "eu" ? "EU only" : "Unrestricted"}
								<SectionDescription>
									{policy.data.mode === "eu"
										? "Tedix only uses providers verified to process model data in the EU."
										: "This setting does not limit where providers can process model data."}
								</SectionDescription>
							</dd>
						</div>
						<div>
							<dt className="type-tedix-label font-medium">
								{policy.data.mode === "eu"
									? "Allowed providers"
									: "Providers listed for residency"}
							</dt>
							<dd className="type-tedix-body">
								{allowedProvidersText(policy.data)}
							</dd>
						</div>
					</dl>
					<SectionDescription>
						Only organization owners and admins can change this setting. For
						help making a change, contact Tedix through your organization’s
						support channel and tell them where your model data needs to be
						processed.
					</SectionDescription>
				</>
			) : (
				<LoadingArea className="h-24" label="Loading data residency" />
			)}
		</PageSection>
	);
}
