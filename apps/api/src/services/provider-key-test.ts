import { AwsV4Signer } from "aws4fetch";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import type { RunnerProviderApiKey } from "@tedix/api-contract/schemas/runner-policy";
import type { testProviderKeyResultSchema } from "@tedix/api-contract/schemas/runner-provider-io";
import {
	azureKeyResource,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import type { z } from "zod";
import { readBytesCapped, readTextPrefix } from "@tedix/worker-kit/capped-body";
import type { ResidencyDestination } from "./data-residency";
import { listProviderKeyModels } from "./provider-key-models";
import { testCallUsage, type ProviderTestGuard } from "./provider-test-usage";

export type ProviderKeyTestResult = z.infer<typeof testProviderKeyResultSchema>;

const TEST_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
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

/** Never echo the key, even when a vendor reflects its request. */
function scrub(text: string, secrets: string[]) {
	let clean = text;
	for (const secret of secrets)
		if (secret.length >= 8) clean = clean.split(secret).join("[key]");
	return clean.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * 401/403: the vendor refused the key. 404: the key is accepted but the test
 * model is not available to it. 429: the key is valid but limited. Anything
 * else means no usable answer.
 */
function failedStatus(http: number): ProviderKeyTestResult["status"] {
	if (http === 401 || http === 403) return "auth_failed";
	if (http === 429) return "rate_limited";
	return http === 404 ? "no_models" : "unreachable";
}

const VENDOR_NAMES: Record<RunnerProviderApiKey["vendor"], string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	"azure-openai": "Azure OpenAI",
	"aws-bedrock": "AWS Bedrock",
	"workers-ai": "Cloudflare Workers AI",
	google: "Google",
};

/** One plain sentence that leads a failed test, by vendor and HTTP status. */
function failureSentence(
	vendor: RunnerProviderApiKey["vendor"],
	http: number,
	model: string,
) {
	const name = VENDOR_NAMES[vendor];
	if (http === 401 || http === 403)
		return `${name} refused this key: check it is active`;
	if (http === 404)
		return `The key works but cannot use ${model || "the test model"}`;
	if (http === 429)
		return `The key is valid but rate-limited or out of credit with ${name}`;
	return `${name} did not answer the test call`;
}

/** The sentence first, then the vendor's own words with the key removed. */
function describeFailure(
	sentence: string,
	detail: string,
	secrets: string[],
): string {
	const lead = `${sentence}.`;
	const rest = scrub(detail, secrets);
	return rest ? `${lead} ${rest}`.slice(0, 300) : lead.slice(0, 300);
}

/** An HTTP answer that is not a success, from a call made before the test call. */
class VendorHttpError extends Error {
	constructor(
		readonly http: number,
		readonly detail: string,
	) {
		super(detail);
	}
}

/** The success body as JSON, or null when it is oversized or not JSON. */
async function readSuccessJson(response: Response): Promise<unknown> {
	try {
		const bytes = await readBytesCapped(response, MAX_JSON_BYTES);
		if (!bytes) {
			if (!response.bodyUsed)
				void response.body?.cancel().catch(() => undefined);
			return null;
		}
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		return null;
	}
}

async function failure(
	response: Response,
	secrets: string[],
	vendor: RunnerProviderApiKey["vendor"],
	model: string,
) {
	const detail = await readTextPrefix(response, MAX_ERROR_BYTES).catch(
		() => "",
	);
	return {
		status: failedStatus(response.status),
		error: describeFailure(
			failureSentence(vendor, response.status, model),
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
		redirect: "manual",
		signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
	});
	const text = await readTextPrefix(response, MAX_ERROR_BYTES);
	const account = /<Account>(\d{12})<\/Account>/.exec(text)?.[1];
	if (!response.ok)
		throw new VendorHttpError(
			response.status,
			`${response.status} ${/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? response.statusText}`,
		);
	if (!account) throw new Error("AWS did not return an account for the key");
	return account;
}

/** Where a test call goes and how it is sent, straight to the key's vendor. */
type TestCall = {
	destination: ResidencyDestination;
	url: string;
	headers: HeadersInit;
	body: string;
};

const direct = { gatewayAccountId: null, gatewayId: null } as const;

/**
 * Send one short call with an organization's own key and report whether the
 * vendor answered. The call goes straight to the key's vendor, account and
 * region, so it needs only that key and none of Tedix's own provider
 * accounts. Before the call the guard checks the organization's data
 * residency and the provider's spend limit; after it, the guard records the
 * usage the organization's key paid. A Bedrock key also reports its AWS
 * account, which admission needs to run calls in that account.
 */
export async function testProviderKey(input: {
	apiKey: RunnerProviderApiKey;
	secret: string;
	model?: string;
	connectionOnly?: boolean;
	guard?: ProviderTestGuard;
	fetchImpl?: typeof fetch;
}): Promise<ProviderKeyTestResult & { refused?: true }> {
	const { apiKey, secret, guard } = input;
	const fetchImpl = input.fetchImpl ?? fetch;
	let model =
		input.model ??
		(apiKey.vendor === "azure-openai"
			? (apiKey.deployment ?? "")
			: DEFAULT_MODELS[apiKey.vendor]);
	const startedAt = Date.now();
	const done = (
		result: Partial<Pick<ProviderKeyTestResult, "status" | "models">> &
			Omit<
				ProviderKeyTestResult,
				"latencyMs" | "model" | "status" | "models"
			> & {
				refused?: true;
			},
	): ProviderKeyTestResult & { refused?: true } => ({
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
		let models: string[] = [];
		let listed = false;
		if (
			apiKey.vendor === "anthropic" ||
			apiKey.vendor === "openai" ||
			apiKey.vendor === "google"
		) {
			try {
				models = (await listProviderKeyModels({ apiKey, secret, fetchImpl }))
					.filter(Boolean)
					.slice(0, 500);
				listed = true;
			} catch {
				// Listing failure still allows the inference test on a known model.
			}
			if (input.connectionOnly && models.length > 0) return done({ ok: true });
			if (!input.model && listed)
				model = pickSmallModel(apiKey.vendor, models) ?? model;
		}
		let call: TestCall;
		let accountId: string | undefined;
		const json = { "content-type": "application/json" };
		if (apiKey.vendor === "workers-ai") {
			const account = apiKey.accountId ?? "";
			call = {
				destination: {
					...direct,
					provider: "workers-ai",
					requestModel: model,
					providerOrigin: "https://api.cloudflare.com",
					providerResource: account,
					deployment: model,
				},
				url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
				headers: { ...json, authorization: `Bearer ${secret}` },
				body: JSON.stringify({
					messages: [{ role: "user", content: PROMPT }],
					max_tokens: 8,
				}),
			};
		} else if (apiKey.vendor === "aws-bedrock") {
			if (!aws)
				return done({
					ok: false,
					error: "Enter both the access key id and the secret access key",
				});
			const region = apiKey.region ?? "us-east-1";
			accountId = await awsAccount(aws, region, fetchImpl);
			// Anthropic models on Bedrock answer on Mantle's Messages API.
			const messages = model.startsWith("anthropic.");
			const origin = messages
				? `https://bedrock-mantle.${region}.api.aws`
				: `https://bedrock-runtime.${region}.amazonaws.com`;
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
			const signed = await new AwsV4Signer({
				url: `${origin}${messages ? "/anthropic/v1/messages" : `/model/${encodeURIComponent(model)}/converse`}`,
				method: "POST",
				headers: messages
					? { ...json, "anthropic-version": "2023-06-01" }
					: json,
				body,
				...aws,
				region,
				service: messages ? "bedrock-mantle" : "bedrock",
			}).sign();
			call = {
				destination: {
					...direct,
					provider: "aws-bedrock",
					requestModel: model,
					providerOrigin: origin,
					providerResource: accountId,
					deployment: model,
				},
				url: signed.url.href,
				headers: signed.headers,
				body,
			};
		} else if (apiKey.vendor === "azure-openai") {
			const resource = azureKeyResource(apiKey.endpoint);
			if (!resource)
				return done({
					ok: false,
					error:
						"Use the Azure OpenAI resource address, e.g. https://example.openai.azure.com",
				});
			const origin = `https://${resource}.openai.azure.com`;
			call = {
				destination: {
					...direct,
					provider: "azure-openai",
					requestModel: model,
					providerOrigin: origin,
					providerResource: resource,
					deployment: model,
				},
				url: `${origin}/openai/deployments/${encodeURIComponent(model)}/chat/completions?api-version=2024-10-21`,
				headers: { ...json, "api-key": secret },
				body: JSON.stringify({
					max_completion_tokens: 16,
					messages: [{ role: "user", content: PROMPT }],
				}),
			};
		} else {
			const provider =
				apiKey.vendor === "google" ? "google-ai-studio" : apiKey.vendor;
			const origin = VENDOR_KEY_ORIGINS[provider];
			const destination: ResidencyDestination = {
				...direct,
				provider,
				requestModel: model,
				providerOrigin: origin,
				providerResource: null,
				deployment: model,
			};
			call =
				apiKey.vendor === "anthropic"
					? {
							destination,
							url: `${origin}/v1/messages`,
							headers: {
								...json,
								"x-api-key": secret,
								"anthropic-version": "2023-06-01",
							},
							body: JSON.stringify({
								model,
								max_tokens: 8,
								messages: [{ role: "user", content: PROMPT }],
							}),
						}
					: apiKey.vendor === "google"
						? {
								destination,
								url: `${origin}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
								headers: { ...json, "x-goog-api-key": secret },
								body: JSON.stringify({
									contents: [{ role: "user", parts: [{ text: PROMPT }] }],
									generationConfig: { maxOutputTokens: 16 },
								}),
							}
						: {
								destination,
								url: `${origin}/v1/chat/completions`,
								headers: { ...json, authorization: `Bearer ${secret}` },
								body: JSON.stringify({
									model,
									max_completion_tokens: 16,
									messages: [{ role: "user", content: PROMPT }],
								}),
							};
		}
		const account = accountId ? { accountId } : {};
		const refused = guard ? await guard.admit(call.destination) : null;
		if (refused)
			return done({
				ok: false,
				error: refused.slice(0, 300),
				refused: true,
				...account,
			});
		const response = await fetchImpl(call.url, {
			method: "POST",
			headers: call.headers,
			body: call.body,
			redirect: "manual",
			signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
		});
		if (!response.ok)
			return input.connectionOnly
				? (await response.body?.cancel(), done({ ok: false, ...account }))
				: done({
						ok: false,
						...(await failure(response, secrets, apiKey.vendor, model)),
						...account,
					});
		const usage = testCallUsage(await readSuccessJson(response));
		if (usage && guard)
			await guard.record(call.destination, usage).catch((cause: unknown) =>
				console.warn("Provider test usage row failed", {
					vendor: apiKey.vendor,
					message: String(cause).slice(0, 200),
				}),
			);
		if (input.connectionOnly) return done({ ok: true, ...account });
		return done({
			ok: true,
			status: listed && models.length === 0 ? "no_models" : "ok",
			models,
			...account,
		});
	} catch (error) {
		if (error instanceof VendorHttpError)
			return done({
				ok: false,
				status: failedStatus(error.http),
				error: describeFailure(
					failureSentence(apiKey.vendor, error.http, model),
					error.detail,
					secrets,
				),
			});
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
