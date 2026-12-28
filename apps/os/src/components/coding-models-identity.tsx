import { computer } from "@/lib/this-computer";
import {
	type RunnerProvider,
	type RunnerProviderKind,
} from "@tedix/api-contract/schemas/runner-providers";
import { AppLogo } from "@/components/app-logo";

/** Short kind labels for the compact rows. */
export const KIND_LABELS: Record<RunnerProviderKind, string> = {
	tedix_included: "Included",
	api_key: "Your key",
	gateway: "Your gateway",
	subscription: "Subscription",
	local: `This ${computer}`,
};

const LOGO_DOMAINS: Record<string, string> = {
	anthropic: "anthropic.com",
	openai: "openai.com",
	"azure-openai": "azure.microsoft.com",
	azure: "azure.microsoft.com",
	"aws-bedrock": "aws.amazon.com",
	"amazon-bedrock": "aws.amazon.com",
	"workers-ai": "cloudflare.com",
	cloudflare: "cloudflare.com",
	google: "gemini.google.com",
	"google-vertex": "cloud.google.com",
	codex: "openai.com",
	"claude-code": "claude.ai",
	claude: "claude.ai",
	devin: "devin.ai",
	antigravity: "antigravity.google",
	cursor: "cursor.com",
	opencode: "opencode.ai",
	openrouter: "openrouter.ai",
};

/** The website whose icon stands for a provider, when one is known. */
function providerDomain(provider: RunnerProvider): string | null {
	if (provider.gateway?.type === "cloudflare-ai-gateway")
		return "cloudflare.com";
	if (provider.gateway?.type === "openai-compatible") {
		try {
			return new URL(provider.gateway.baseUrl).hostname
				.split(".")
				.slice(-2)
				.join(".");
		} catch {
			return null;
		}
	}
	for (const key of [
		provider.apiKey?.vendor,
		provider.executor === "opencode" ? undefined : provider.executor,
		provider.vendor,
		provider.priceList?.provider,
		provider.executor,
	])
		if (key && LOGO_DOMAINS[key]) return LOGO_DOMAINS[key];
	return null;
}

export function ProviderLogo({
	provider,
	className,
}: {
	provider: RunnerProvider;
	className?: string;
}) {
	return (
		<AppLogo
			id={provider.name}
			name={provider.name}
			domain={providerDomain(provider)}
			size="sm"
			decorative
			className={className}
		/>
	);
}
