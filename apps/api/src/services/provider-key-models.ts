import { AwsV4Signer } from "aws4fetch";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";
import { parseAwsKeySecret } from "@tedix/api-contract/utils/runner-providers";
import { readBytesCapped } from "@tedix/worker-kit/capped-body";
import { z } from "zod";

const MAX_PAGE_BYTES = 1024 * 1024;
const MAX_PAGES = 20;

const modelData = z.object({ data: z.array(z.object({ id: z.string() })) });
const anthropicPage = modelData.extend({
	has_more: z.boolean().optional(),
	last_id: z.string().nullish(),
});
const googlePage = z.object({
	models: z
		.array(
			z.object({
				name: z.string(),
				supportedGenerationMethods: z.array(z.string()),
			}),
		)
		.default([]),
	nextPageToken: z.string().optional(),
});
const bedrockModels = z.object({
	modelSummaries: z.array(z.object({ modelId: z.string() })),
});
const bedrockProfiles = z.object({
	inferenceProfileSummaries: z
		.array(z.object({ inferenceProfileId: z.string() }))
		.default([]),
	nextToken: z.string().nullish(),
});

export async function listProviderKeyModels(input: {
	apiKey: RunnerProviderApiKey;
	secret: string;
	fetchImpl?: typeof fetch;
	/** The existing test call can list through the same gateway it uses for inference. */
	gateway?: { root: string; headers: Record<string, string> };
}): Promise<string[]> {
	const { apiKey, secret, gateway, fetchImpl = fetch } = input;
	const signal = AbortSignal.timeout(20_000);
	const unavailable = () =>
		baseErrorConstructors.BAD_GATEWAY({
			message: "Tedix could not read the provider's model list.",
		});
	const read = async <T>(
		url: URL,
		headers: HeadersInit,
		schema: z.ZodType<T>,
		refused?: T,
	) => {
		const response = await fetchImpl(url.href, {
			headers,
			signal,
			redirect: "manual",
		}).catch(() => {
			throw unavailable();
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			if (response.status === 401 || response.status === 403) {
				if (refused !== undefined) return refused;
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"The provider refused access to its model list. Check the key and its permissions.",
				});
			}
			if (response.status === 429)
				throw baseErrorConstructors.BAD_GATEWAY({
					message:
						"The provider is limiting requests right now. Try again shortly.",
				});
			throw unavailable();
		}
		const bytes = await readBytesCapped(response, MAX_PAGE_BYTES).catch(() => {
			throw unavailable();
		});
		if (!bytes) {
			if (!response.bodyUsed)
				void response.body?.cancel().catch(() => undefined);
			throw unavailable();
		}
		try {
			return schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
		} catch {
			throw unavailable();
		}
	};

	switch (apiKey.vendor) {
		case "openai": {
			const url = new URL(
				`${gateway?.root ?? "https://api.openai.com/v1"}/models`,
			);
			const { data } = await read(
				url,
				{
					...gateway?.headers,
					authorization: `Bearer ${secret}`,
				},
				modelData,
			);
			// OpenAI's model list does not include capability metadata.
			const nonChatFamily =
				/^(?:text-embedding|whisper|tts|dall-e|gpt-image|chatgpt-image|sora|text-moderation|omni-moderation|gpt-(?:audio|realtime))(?:-|$)/;
			const specialized4o =
				/^gpt-4o(?:-mini)?-(?:audio|realtime|transcribe|tts)(?:-|$)/;
			// These only work on /v1/completions; own-key chat uses Responses.
			const completionsOnly =
				/^(?:babbage|davinci)-\d+$|^gpt-3\.5-turbo-instruct(?:-|$)/;
			return data
				.map((model) => model.id)
				.filter(
					(id) =>
						!nonChatFamily.test(id) &&
						!specialized4o.test(id) &&
						!completionsOnly.test(id),
				);
		}
		case "aws-bedrock": {
			const credentials = parseAwsKeySecret(secret);
			const region = apiKey.region;
			if (!credentials || !region)
				throw baseErrorConstructors.BAD_REQUEST({
					message: "The saved Bedrock key needs AWS credentials and a region.",
				});
			const domain = region.startsWith("cn-")
				? "amazonaws.com.cn"
				: "amazonaws.com";
			const sign = (path: string, query?: Record<string, string>) => {
				const url = new URL(`https://bedrock.${region}.${domain}${path}`);
				for (const [name, value] of Object.entries(query ?? {}))
					url.searchParams.set(name, value);
				return new AwsV4Signer({
					url: url.href,
					method: "GET",
					...credentials,
					region,
					service: "bedrock",
				}).sign();
			};
			const signed = await sign("/foundation-models", {
				byOutputModality: "TEXT",
				byInferenceType: "ON_DEMAND",
			});
			const { modelSummaries } = await read(
				signed.url,
				signed.headers,
				bedrockModels,
			);
			const ids = modelSummaries.map((model) => model.modelId);
			const cursors = new Set<string>();
			let token: string | undefined;
			// The foundation models already used one page of the refresh budget.
			for (let pageCount = 1; pageCount < MAX_PAGES; pageCount++) {
				const request = await sign(
					"/inference-profiles",
					token ? { nextToken: token } : undefined,
				);
				// A key may list foundation models without ListInferenceProfiles.
				const page = await read(request.url, request.headers, bedrockProfiles, {
					inferenceProfileSummaries: [],
					nextToken: null,
				});
				for (const profile of page.inferenceProfileSummaries)
					ids.push(profile.inferenceProfileId);
				if (!page.nextToken) return [...new Set(ids)];
				if (cursors.has(page.nextToken)) throw unavailable();
				cursors.add(page.nextToken);
				token = page.nextToken;
			}
			throw unavailable();
		}
		case "anthropic":
		case "google": {
			const anthropic = apiKey.vendor === "anthropic";
			const url = new URL(
				anthropic
					? `${gateway?.root ?? "https://api.anthropic.com"}/v1/models?limit=100`
					: `${gateway?.root ?? "https://generativelanguage.googleapis.com"}/v1beta/models?pageSize=1000`,
			);
			const headers = new Headers(gateway?.headers);
			if (anthropic) {
				headers.set("x-api-key", secret);
				headers.set("anthropic-version", "2023-06-01");
			} else {
				headers.set("x-goog-api-key", secret);
			}
			const models: string[] = [];
			const cursors = new Set<string>();
			const cursorParam = anthropic ? "after_id" : "pageToken";
			for (let pageCount = 0; pageCount < MAX_PAGES; pageCount++) {
				let cursor: string | null | undefined;
				if (anthropic) {
					const page = await read(url, headers, anthropicPage);
					for (const model of page.data) models.push(model.id);
					if (page.has_more && !page.last_id) throw unavailable();
					cursor = page.has_more ? page.last_id : undefined;
				} else {
					const page = await read(url, headers, googlePage);
					for (const model of page.models)
						if (model.supportedGenerationMethods.includes("generateContent"))
							models.push(model.name.replace(/^models\//, ""));
					cursor = page.nextPageToken;
				}
				if (gateway || !cursor) return models;
				if (cursors.has(cursor)) throw unavailable();
				cursors.add(cursor);
				url.searchParams.set(cursorParam, cursor);
			}
			throw unavailable();
		}
		default:
			throw baseErrorConstructors.BAD_REQUEST({
				message: "This provider does not offer a model list here.",
			});
	}
}
