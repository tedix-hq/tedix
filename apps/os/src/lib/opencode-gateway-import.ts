import { openCodeGatewayImportSchema } from "@tedix/api-contract/schemas/runner-providers";
import { gatewayProviderId } from "@tedix/api-contract/utils/runner-providers";
import * as z from "zod";

export type OpenCodeGatewayImport = z.infer<typeof openCodeGatewayImportSchema>;

const configSchema = z.object({
	provider: z.record(z.string(), z.unknown()),
});
const providerSchema = z.object({
	name: z.string().optional(),
	options: z.object({ baseURL: z.string().optional() }).optional(),
	models: z
		.record(
			z.string(),
			z.object({
				id: z.string().optional(),
				name: z.string().optional(),
				limit: z
					.object({
						context: z.number().optional(),
						input: z.number().optional(),
						output: z.number().optional(),
					})
					.optional(),
				cost: z
					.object({
						input: z.number().optional(),
						output: z.number().optional(),
						cache_read: z.number().optional(),
						cache_write: z.number().optional(),
					})
					.optional(),
			}),
		)
		.optional(),
});

export function parseOpenCodeGateways(
	text: string,
	existingIds: readonly string[],
): OpenCodeGatewayImport[] {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error("Paste valid JSON from opencode.json.");
	}
	const config = configSchema.safeParse(raw);
	const entries = config.success ? Object.entries(config.data.provider) : [];
	if (!entries.length)
		throw new Error(
			"The file needs a provider section with at least one gateway.",
		);

	const taken = new Set(existingIds);
	return entries.map(([providerId, rawProvider], index) => {
		const parsed = providerSchema.safeParse(rawProvider);
		const label = `Provider ${index + 1}`;
		if (!parsed.success)
			throw new Error(
				`${label} has invalid provider settings or model definitions.`,
			);
		const provider = parsed.data;
		const name =
			provider.name ??
			(providerId === "openrouter" ? "OpenRouter" : providerId);
		const id = gatewayProviderId(name);
		if (!id || taken.has(id))
			throw new Error(
				`${label} needs a name that is unique on this page and in the file.`,
			);
		taken.add(id);

		const models = Object.entries(provider.models ?? {}).map(
			([slug, { id: modelId, ...model }]) => [modelId ?? slug, model] as const,
		);
		if (new Set(models.map(([slug]) => slug)).size !== models.length)
			throw new Error(`${label} lists a model ID more than once.`);
		// Copy only the address and model metadata. Credentials and headers in
		// the source file are never interpreted or included in the import.
		const result = openCodeGatewayImportSchema.safeParse({
			name,
			baseUrl:
				provider.options?.baseURL?.trim() ??
				(providerId === "openrouter"
					? "https://openrouter.ai/api/v1"
					: undefined),
			models: Object.fromEntries(models),
		});
		if (!result.success) {
			const field = result.error.issues[0]?.path[0];
			if (field === "baseUrl")
				throw new Error(
					`${label} needs a plain HTTPS address in options.baseURL.`,
				);
			throw new Error(
				`${label} has an invalid name, model ID, token limit or price.`,
			);
		}
		return result.data;
	});
}
