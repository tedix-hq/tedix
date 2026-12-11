import { AwsV4Signer } from "aws4fetch";
import { bedrockExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import type {
	RunnerProviderApiKey,
	testProviderKeyResultSchema,
} from "@tedix/api-contract/schemas/runner-policy";
import { parseAwsKeySecret } from "@tedix/api-contract/utils/runner-providers";
import { signBedrockOwnKey } from "@tedix/workers-ai/bedrock";
import {
	resolveAiGatewayTransport,
	type AiGatewayProvider,
	type AiGatewayTransportEnv,
} from "@tedix/workers-ai/gateway-transport";
import type { z } from "zod";

export type ProviderKeyTestResult = z.infer<typeof testProviderKeyResultSchema>;

const TEST_TIMEOUT_MS = 20_000;
const PROMPT = "Reply with the single word OK.";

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

/** Never echo the key, even when a vendor reflects its request. */
function scrub(text: string, secrets: string[]) {
	let clean = text;
	for (const secret of secrets)
		if (secret.length >= 8) clean = clean.split(secret).join("[key]");
	return clean.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * 401/403: the vendor refused the key. 404: the key is accepted but the test
 * model is not available to it. Anything else means no usable answer.
 */
function failedStatus(http: number): ProviderKeyTestResult["status"] {
	if (http === 401 || http === 403) return "auth_failed";
	return http === 404 ? "no_models" : "unreachable";
}

async function failure(response: Response, secrets: string[]) {
	const detail = await response.text().catch(() => "");
	return {
		status: failedStatus(response.status),
		error: scrub(
			`${response.status} ${response.statusText}${detail ? ` — ${detail}` : ""}`,
			secrets,
		),
	};
}

/** The AWS account that owns a key (STS GetCallerIdentity, signed with the key). */
async function awsAccount(
	key: { accessKeyId: string; secretAccessKey: string },
	region: string,
	fetchImpl: typeof fetch,
) {
	const body = "Action=GetCallerIdentity&Version=2011-06-15";
	const signed = await new AwsV4Signer({
		url: `https://sts.${region}.amazonaws.com/`,
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body,
		...key,
		region,
		service: "sts",
	}).sign();
	const response = await fetchImpl(signed.url, {
		method: "POST",
		headers: signed.headers,
		body,
		signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
	});
	const text = await response.text();
	const account = /<Account>(\d{12})<\/Account>/.exec(text)?.[1];
	if (!response.ok || !account)
		throw new Error(
			`AWS did not accept the key: ${response.status} ${/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? response.statusText}`,
		);
	return account;
}

/**
 * Send one short call with an organization's own key and report whether the
 * vendor answered. Calls go through Tedix's AI Gateway, where a key sent with
 * the request replaces the gateway's stored one; a Workers AI token calls its
 * own Cloudflare account. A Bedrock key also reports its AWS account, which
 * admission needs to run calls in that account.
 */
export async function testProviderKey(input: {
	env: AiGatewayTransportEnv & { AI_GATEWAY_LLM_ID?: string };
	organizationId: string;
	apiKey: RunnerProviderApiKey;
	secret: string;
	model?: string;
	fetchImpl?: typeof fetch;
}): Promise<ProviderKeyTestResult> {
	const { apiKey, secret } = input;
	const fetchImpl = input.fetchImpl ?? fetch;
	let model =
		input.model ??
		(apiKey.vendor === "azure-openai"
			? (apiKey.deployment ?? "")
			: DEFAULT_MODELS[apiKey.vendor]);
	const startedAt = Date.now();
	const done = (
		result: Partial<Pick<ProviderKeyTestResult, "status" | "models">> &
			Omit<ProviderKeyTestResult, "latencyMs" | "model" | "status" | "models">,
	): ProviderKeyTestResult => ({
		model,
		latencyMs: Date.now() - startedAt,
		models: [],
		status: result.ok ? "ok" : "unreachable",
		...result,
	});
	const aws =
		apiKey.vendor === "aws-bedrock" ? parseAwsKeySecret(secret) : null;
	const secrets = aws ? [aws.accessKeyId, aws.secretAccessKey] : [secret];
	try {
		if (apiKey.vendor === "workers-ai") {
			const response = await fetchImpl(
				`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(apiKey.accountId ?? "")}/ai/run/${model}`,
				{
					method: "POST",
					headers: {
						authorization: `Bearer ${secret}`,
						"content-type": "application/json",
					},
					body: JSON.stringify({
						messages: [{ role: "user", content: PROMPT }],
						max_tokens: 8,
					}),
					signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
				},
			);
			return response.ok
				? done({ ok: true })
				: done({ ok: false, ...(await failure(response, secrets)) });
		}
		const segment: AiGatewayProvider =
			apiKey.vendor === "google" ? "google-ai-studio" : apiKey.vendor;
		const transport = resolveAiGatewayTransport(
			input.env,
			input.env.AI_GATEWAY_LLM_ID ?? "",
			segment,
		);
		if (!transport)
			return done({ ok: false, error: "Tedix's AI Gateway is not configured" });
		const metadata = JSON.stringify({
			orgId: input.organizationId,
			source: "provider-key-test",
		});
		const gatewayHeaders = {
			"cf-aig-authorization": `Bearer ${transport.authorization}`,
			"cf-aig-metadata": metadata,
			"cf-aig-skip-cache": "true",
		};
		// The same gateway path lists what the key can use, so the admin can
		// enable those models and the test can call the cheapest one. Bedrock,
		// Azure and Workers AI have no such list here.
		const listUrl =
			apiKey.vendor === "anthropic"
				? `${transport.providerRoot}/v1/models?limit=100`
				: apiKey.vendor === "openai"
					? `${transport.providerRoot}/models`
					: apiKey.vendor === "google"
						? `${transport.providerRoot}/v1beta/models?pageSize=1000`
						: null;
		let models: string[] = [];
		let listed = false;
		if (listUrl) {
			try {
				const listing = await transport.fetch(listUrl, {
					headers:
						apiKey.vendor === "anthropic"
							? {
									...gatewayHeaders,
									"x-api-key": secret,
									"anthropic-version": "2023-06-01",
								}
							: apiKey.vendor === "google"
								? { ...gatewayHeaders, "x-goog-api-key": secret }
								: { ...gatewayHeaders, authorization: `Bearer ${secret}` },
					redirect: "manual",
					signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
				});
				if (listing.ok) {
					const body = (await listing.json()) as {
						data?: Array<{ id?: unknown }>;
						models?: Array<{
							name?: unknown;
							supportedGenerationMethods?: unknown;
						}>;
					};
					// Gemini lists `models/<id>` with the methods each supports.
					const ids =
						apiKey.vendor === "google"
							? (body.models ?? [])
									.filter(
										(entry) =>
											Array.isArray(entry.supportedGenerationMethods) &&
											entry.supportedGenerationMethods.includes(
												"generateContent",
											),
									)
									.map((entry) =>
										typeof entry.name === "string"
											? entry.name.replace(/^models\//, "")
											: null,
									)
							: (body.data ?? []).map((entry) => entry.id);
					models = ids
						.filter((id): id is string => typeof id === "string" && !!id)
						.slice(0, 500);
					listed = true;
				}
			} catch {
				// The call worked; a missing list only means the admin types model ids.
			}
		}
		if (!input.model && listed) {
			const picked =
				apiKey.vendor === "anthropic" ||
				apiKey.vendor === "openai" ||
				apiKey.vendor === "google"
					? pickSmallModel(apiKey.vendor, models)
					: undefined;
			if (picked) model = picked;
		}
		let request: { url: string; headers: HeadersInit; body: string };
		let accountId: string | undefined;
		if (apiKey.vendor === "aws-bedrock") {
			if (!aws)
				return done({
					ok: false,
					error: "Enter both the access key id and the secret access key",
				});
			const region = apiKey.region ?? "us-east-1";
			accountId = await awsAccount(aws, region, fetchImpl);
			const execution = bedrockExecutionIdentity({
				account: accountId,
				region,
				model,
				gatewayAccountId: input.env.AI_GATEWAY_ACCOUNT_ID ?? "gateway",
				gatewayId: input.env.AI_GATEWAY_LLM_ID ?? "gateway",
				transportKind: transport.kind,
			});
			const messages = execution.apiKind === "bedrock-messages";
			const body = JSON.stringify(
				messages
					? {
							model,
							max_tokens: 8,
							messages: [{ role: "user", content: PROMPT }],
						}
					: {
							messages: [{ role: "user", content: [{ text: PROMPT }] }],
							inferenceConfig: { maxTokens: 8 },
						},
			);
			const signed = await signBedrockOwnKey({
				providerRoot: transport.providerRoot,
				suffix: messages
					? "/messages"
					: `/model/${encodeURIComponent(model)}/converse`,
				messages,
				body,
				contentType: "application/json",
				key: { ...aws, execution },
			});
			const headers = new Headers(signed.headers);
			for (const [name, value] of Object.entries(gatewayHeaders))
				headers.set(name, value);
			if (messages) headers.set("anthropic-version", "2023-06-01");
			request = { url: signed.url, headers, body };
		} else if (apiKey.vendor === "anthropic") {
			request = {
				url: `${transport.providerRoot}/v1/messages`,
				headers: {
					...gatewayHeaders,
					"x-api-key": secret,
					"anthropic-version": "2023-06-01",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					model,
					max_tokens: 8,
					messages: [{ role: "user", content: PROMPT }],
				}),
			};
		} else if (apiKey.vendor === "google") {
			request = {
				url: `${transport.providerRoot}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
				headers: {
					...gatewayHeaders,
					"x-goog-api-key": secret,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					contents: [{ role: "user", parts: [{ text: PROMPT }] }],
					generationConfig: { maxOutputTokens: 16 },
				}),
			};
		} else if (apiKey.vendor === "openai") {
			request = {
				url: `${transport.providerRoot}/chat/completions`,
				headers: {
					...gatewayHeaders,
					authorization: `Bearer ${secret}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					model,
					max_completion_tokens: 16,
					messages: [{ role: "user", content: PROMPT }],
				}),
			};
		} else {
			const resource = /^https:\/\/([a-z0-9-]+)\.openai\.azure\.com/i.exec(
				apiKey.endpoint ?? "",
			)?.[1];
			if (!resource)
				return done({
					ok: false,
					error:
						"Use the Azure OpenAI resource address, e.g. https://example.openai.azure.com",
				});
			request = {
				url: `${transport.providerRoot}/${resource}/${encodeURIComponent(model)}/chat/completions?api-version=2024-10-21`,
				headers: {
					...gatewayHeaders,
					"api-key": secret,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					max_completion_tokens: 16,
					messages: [{ role: "user", content: PROMPT }],
				}),
			};
		}
		const response = await transport.fetch(request.url, {
			method: "POST",
			headers: request.headers,
			body: request.body,
			redirect: "manual",
			signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
		});
		const account = accountId ? { accountId } : {};
		if (!response.ok)
			return done({
				ok: false,
				...(await failure(response, secrets)),
				...account,
			});
		return done({
			ok: true,
			status: listed && models.length === 0 ? "no_models" : "ok",
			models,
			...account,
		});
	} catch (error) {
		return done({
			ok: false,
			status: "unreachable",
			error: scrub(
				error instanceof Error ? error.message : String(error),
				secrets,
			),
		});
	}
}
