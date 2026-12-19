import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";

/**
 * Last resort when the vendor's model list cannot be read and the admin names
 * none. Anthropic, OpenAI and Google keys normally test the cheapest listed
 * model.
 */
const DEFAULT_MODELS: Record<RunnerProviderApiKey["vendor"], string> = {
	anthropic: "claude-haiku-4-5",
	openai: "gpt-4o-mini",
	"azure-openai": "",
	"aws-bedrock": "us.anthropic.claude-haiku-4-5-20251001-v1:0",
	"workers-ai": "@cf/meta/llama-3.1-8b-instruct-fast",
	google: "gemini-flash-lite-latest",
};

export function defaultKeyTestModel(apiKey: RunnerProviderApiKey): string {
	return apiKey.vendor === "azure-openai"
		? (apiKey.deployment ?? "")
		: DEFAULT_MODELS[apiKey.vendor];
}

/**
 * The model a Bedrock key is tested on: the key's first model that is turned
 * on, else the catalog's first Bedrock model for a key that lists none.
 */
export function bedrockKeyTestModel(
	models: Record<string, { hidden?: boolean }> | undefined,
	catalogModel: string | undefined,
): string | undefined {
	return (
		Object.keys(models ?? {}).find((slug) => !models?.[slug]?.hidden) ??
		catalogModel
	);
}

/**
 * The cheapest current model in a vendor's model list: the smallest tier
 * (Haiku; nano, then mini; Flash-Lite, then Flash), newest first within it.
 */
export function pickSmallModel(
	vendor: "anthropic" | "openai" | "google",
	listed: string[],
): string | undefined {
	if (vendor === "google") {
		// Google keeps `gemini-flash-lite-latest` on its current Flash-Lite.
		if (listed.includes(DEFAULT_MODELS.google)) return DEFAULT_MODELS.google;
		const version = (id: string) =>
			Number(/^gemini-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? Number.NaN);
		const tier = (id: string) =>
			id.includes("-flash-lite") ? 0 : id.includes("-flash") ? 1 : 2;
		return listed
			.filter(
				(id) =>
					Number.isFinite(version(id)) &&
					!/image|tts|live|audio|preview|exp|embedding|research|customtools/.test(
						id,
					),
			)
			.sort((a, b) => tier(a) - tier(b) || version(b) - version(a))[0];
	}
	if (vendor === "anthropic") {
		// Anthropic lists newest first.
		const tier = (id: string) =>
			id.includes("haiku") ? 0 : id.includes("sonnet") ? 1 : 2;
		return listed
			.filter((id) => id.startsWith("claude-"))
			.map((id, index) => ({ id, index }))
			.sort((a, b) => tier(a.id) - tier(b.id) || a.index - b.index)[0]?.id;
	}
	const version = (id: string) =>
		Number(/^gpt-(\d+(?:\.\d+)?)/.exec(id)?.[1] ?? Number.NaN);
	const tier = (id: string) =>
		id.includes("-nano") ? 0 : id.includes("-mini") ? 1 : 2;
	return listed
		.filter(
			(id) =>
				Number.isFinite(version(id)) &&
				!/audio|realtime|image|transcribe|tts|search|codex|instruct|preview|chat-latest|deep-research/.test(
					id,
				),
		)
		.sort(
			(a, b) =>
				tier(a) - tier(b) || version(b) - version(a) || a.length - b.length,
		)[0];
}
