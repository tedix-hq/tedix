import { isOwnComputerModelId } from "@tedix/api-contract/schemas/runner-chat-turn";

/** Who made a model, for grouping a list: the name people know it by. */
export interface ModelMaker {
	id: string;
	name: string;
	/** The website whose icon stands for it, when one is known. */
	domain: string | null;
}

export const OWN_COMPUTER_MAKER: ModelMaker = {
	id: "own-computer",
	name: "On your computer",
	domain: null,
};

const OTHER_MAKER: ModelMaker = { id: "other", name: "Other", domain: null };

/** Checked in order against a model's name and id. */
const MAKERS: readonly (ModelMaker & { match: RegExp })[] = [
	{
		id: "openai",
		name: "OpenAI",
		domain: "openai.com",
		match: /\bgpt|\bo[134]\b|codex|openai/,
	},
	{
		id: "anthropic",
		name: "Anthropic",
		domain: "anthropic.com",
		match: /claude|anthropic/,
	},
	{
		id: "google",
		name: "Google",
		domain: "gemini.google.com",
		match: /gemini|gemma|google/,
	},
	{ id: "meta", name: "Meta", domain: "meta.com", match: /llama|\bmeta\b/ },
	{ id: "qwen", name: "Qwen", domain: "qwen.ai", match: /qwen|qwq/ },
	{
		id: "mistral",
		name: "Mistral",
		domain: "mistral.ai",
		match: /mistral|codestral|pixtral/,
	},
	{
		id: "deepseek",
		name: "DeepSeek",
		domain: "deepseek.com",
		match: /deepseek/,
	},
	{
		id: "moonshot",
		name: "Moonshot",
		domain: "moonshot.ai",
		match: /kimi|moonshot/,
	},
	{ id: "xai", name: "xAI", domain: "x.ai", match: /grok|\bxai\b/ },
];

/**
 * A hosted model is known by who made it, not by who serves it: GPT on Azure
 * and Claude on Bedrock group under OpenAI and Anthropic. A model that answers
 * on the person's own computer groups by where it runs.
 */
export function modelMaker(model: {
	ref: string;
	label: string;
	modelId?: string;
}): ModelMaker {
	if (isOwnComputerModelId(model.ref)) return OWN_COMPUTER_MAKER;
	const text = `${model.label} ${model.modelId ?? ""}`.toLowerCase();
	return MAKERS.find(({ match }) => match.test(text)) ?? OTHER_MAKER;
}
