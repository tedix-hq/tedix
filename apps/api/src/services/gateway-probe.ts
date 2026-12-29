import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { readBytesCapped, readTextPrefix } from "@tedix/worker-kit/capped-body";
import { applyGatewayKey } from "@tedix/workers-ai/customer-gateway";
import type { z } from "zod";
import type { testRunnerGatewayResultSchema } from "@tedix/api-contract/schemas/runner-provider-io";
import type { ResidencyDestination } from "./data-residency";
import { accountHasNoCredit, vendorMessage } from "./provider-key-test";
import { testCallUsage, type ProviderTestGuard } from "./provider-test-usage";

export type GatewayProbeResult = z.infer<typeof testRunnerGatewayResultSchema>;

const PROBE_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;

type Status = GatewayProbeResult["status"];

const tinyChat = (model: string) => ({
	model,
	messages: [{ role: "user", content: "Reply with the word ok." }],
	max_tokens: 16,
});

/** 401/403 mean the key is refused, 429 a throttled gateway; anything else that fails means no usable answer. */
const failedStatus = (http: number, detail = ""): Status => {
	if (accountHasNoCredit(http, detail)) return "no_credit";
	if (http === 401 || http === 403) return "auth_failed";
	return http === 429 ? "rate_limited" : "unreachable";
};

const short = (text: string) => text.replace(/\s+/g, " ").slice(0, 300);

/** Never echo the key or an extra header value, even when a gateway reflects its request. */
const scrub = (
	text: string,
	apiKey: string,
	extraHeaders: Readonly<Record<string, string>> = {},
) => {
	const secrets: Array<[string, string]> = [
		...Object.values(extraHeaders).map((value): [string, string] => [
			value,
			"[header]",
		]),
		[apiKey, "[key]"],
	];
	let scrubbed = text;
	for (const [value, label] of secrets
		.filter(([value]) => value)
		.sort((a, b) => b[0].length - a[0].length))
		scrubbed = scrubbed.split(value).join(label);
	return short(scrubbed);
};

/** An address that serves a web page is not a model gateway, whatever its status. */
const isWebPage = (response: Response, body = "") =>
	/^text\/html\b/i.test(response.headers.get("content-type") ?? "") ||
	body.trimStart().startsWith("<");

/** Says it in words: the page's own code means nothing to the person. */
const notAGateway = (http: number) =>
	`The address did not answer like a model gateway (HTTP ${http}). Check the gateway address.`;

/** What a failed answer means and what to do next, before the gateway's own words. */
function gatewayFailure(http: number, model?: string, detail = ""): string {
	if (accountHasNoCredit(http, detail))
		return `The gateway knows this key, but its account has no credit left or has reached its spending limit (HTTP ${http}). Add credit there, then try again.`;
	if (http === 401 || http === 403)
		return `The gateway refused the key (HTTP ${http}). Check that you copied all of it and that it is still active.`;
	if (http === 429)
		return `The gateway is getting too many requests from this account right now (HTTP 429). Wait a minute, then try again.`;
	if (http === 404 && model)
		return `The gateway does not offer ${model} (HTTP 404). Name another model.`;
	return http >= 500
		? `The gateway did not answer the call (HTTP ${http}). It may be down, so try again in a few minutes.`
		: `The gateway refused the call (HTTP ${http}). Check the details and try again.`;
}

const NO_ANSWER =
	"The gateway did not answer. Check the address, or try again in a few minutes.";

async function readGatewayJson(response: Response): Promise<unknown> {
	const bytes = await readBytesCapped(response, MAX_JSON_BYTES);
	if (!bytes) {
		// A declared oversize body is rejected by the reader before it is opened.
		if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
		throw new Error("Gateway response exceeds 1 MiB");
	}
	return JSON.parse(new TextDecoder().decode(bytes));
}

const readGatewayError = (response: Response) =>
	readTextPrefix(response, MAX_ERROR_BYTES);

async function readGatewayModels(response: Response): Promise<string[] | null> {
	const body = await readGatewayJson(response).catch((error: unknown) => {
		if (error instanceof SyntaxError) return null;
		throw error;
	});
	if (
		!body ||
		typeof body !== "object" ||
		!("data" in body) ||
		!Array.isArray(body.data)
	)
		return null;

	const models: string[] = [];
	for (const entry of body.data as unknown[]) {
		if (!entry || typeof entry !== "object" || !("id" in entry)) continue;
		if (typeof entry.id !== "string" || entry.id.length === 0) continue;
		models.push(entry.id);
		if (models.length === 500) break;
	}
	return body.data.length > 0 && models.length === 0 ? null : models;
}

async function send(
	fetchImpl: typeof fetch,
	url: string,
	apiKey: string,
	extraHeaders: Readonly<Record<string, string>>,
	body?: unknown,
) {
	// The same key headers chat sends, so a passing test means chat can call.
	const headers = new Headers(
		body === undefined ? {} : { "content-type": "application/json" },
	);
	applyGatewayKey(headers, url, apiKey, extraHeaders);
	return fetchImpl(url, {
		method: body === undefined ? "GET" : "POST",
		redirect: "manual",
		signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

/**
 * Where a gateway's test call is processed, named as admission names the
 * gateway's chat calls: its provider id and model at the gateway's origin.
 */
function gatewayDestination(
	baseUrl: string,
	providerId: string | undefined,
	model: string,
): ResidencyDestination {
	return {
		provider: "tenant",
		requestModel: `${providerId ?? "gateway"}/${model}`,
		providerOrigin: new URL(baseUrl).origin,
		providerResource: null,
		deployment: model,
		gatewayAccountId: null,
		gatewayId: null,
	};
}

/**
 * Send the tiny chat call once the guard admits it, and record the usage the
 * gateway's own key paid. Returns null when the guard refused the call.
 */
async function sendTestChat(
	fetchImpl: typeof fetch,
	input: {
		baseUrl: string;
		apiKey: string;
		extraHeaders: Readonly<Record<string, string>>;
		providerId?: string;
		guard?: ProviderTestGuard;
	},
	model: string,
): Promise<{ refused: string } | { response: Response }> {
	const destination = gatewayDestination(
		input.baseUrl,
		input.providerId,
		model,
	);
	const refused = input.guard ? await input.guard.admit(destination) : null;
	if (refused) return { refused };
	const response = await send(
		fetchImpl,
		`${input.baseUrl}/chat/completions`,
		input.apiKey,
		input.extraHeaders,
		tinyChat(model),
	);
	if (response.ok && input.guard) {
		const usage = testCallUsage(
			await readGatewayJson(response).catch(() => null),
		);
		if (usage)
			await input.guard.record(destination, usage).catch((cause: unknown) =>
				console.warn("Gateway test usage row failed", {
					message: String(cause).slice(0, 200),
				}),
			);
	}
	return { response };
}

/** A scheduled check makes one request using the saved gateway's chat headers. */
export async function probeGatewayConnection(input: {
	baseUrl: string;
	apiKey: string;
	extraHeaders: Readonly<Record<string, string>>;
	model?: string;
	providerId?: string;
	guard?: ProviderTestGuard;
	fetchImpl?: typeof fetch;
}): Promise<"ok" | "failed" | "refused"> {
	const { baseUrl, apiKey, model, fetchImpl = fetch } = input;
	if (modelRouteTargetBlockReason(baseUrl)) return "failed";
	try {
		if (model) {
			const sent = await sendTestChat(fetchImpl, input, model);
			if ("refused" in sent) return "refused";
			if (!sent.response.bodyUsed) await sent.response.body?.cancel();
			return sent.response.ok && !isWebPage(sent.response) ? "ok" : "failed";
		}
		const response = await send(
			fetchImpl,
			`${baseUrl}/models`,
			apiKey,
			input.extraHeaders,
		);
		if (!response.ok) {
			await response.body?.cancel();
			return "failed";
		}
		const body = (await readGatewayJson(response)) as { data?: unknown };
		return Array.isArray(body.data) && body.data.length > 0 ? "ok" : "failed";
	} catch {
		return "failed";
	}
}

/**
 * List a gateway's models (where it has `/models`) and send one short chat
 * call. Cloudflare AI Gateway has no model list, so the admin names models.
 */
export async function probeGateway(input: {
	baseUrl: string;
	apiKey: string;
	/** Extra headers the gateway needs, as chat sends them. */
	extraHeaders?: Readonly<Record<string, string>>;
	model?: string;
	/** The saved provider the gateway belongs to, if it is saved. */
	providerId?: string;
	guard?: ProviderTestGuard;
	fetchImpl?: typeof fetch;
}): Promise<GatewayProbeResult & { refused?: true }> {
	const fetchImpl = input.fetchImpl ?? fetch;
	const blocked = modelRouteTargetBlockReason(input.baseUrl);
	if (blocked)
		return {
			status: "unreachable",
			models: [],
			modelsError: short(blocked),
			call: { ok: false, model: null, latencyMs: 0, error: short(blocked) },
		};
	let models: string[] = [];
	let modelsError: string | undefined;
	let listed = false;
	let listStatus: Status | undefined;
	// Naming a model does not help against a refused key or a gateway that is down.
	let listFailure: string | undefined;
	let listedPage: number | undefined;
	try {
		const response = await send(
			fetchImpl,
			`${input.baseUrl}/models`,
			input.apiKey,
			input.extraHeaders ?? {},
		);
		if (isWebPage(response)) listedPage = response.status;
		if (response.ok) {
			const modelList = await readGatewayModels(response);
			if (modelList === null) {
				modelsError =
					"Could not read the gateway's model list. Check the gateway address.";
			} else {
				models = modelList;
				listed = true;
			}
		} else {
			void response.body?.cancel().catch(() => undefined);
			const failed = failedStatus(response.status);
			if (failed !== "unreachable" || response.status >= 500)
				listFailure = gatewayFailure(response.status);
			modelsError =
				listFailure ??
				`The gateway has no model list (HTTP ${response.status})`;
			if (failed !== "unreachable") listStatus = failed;
		}
	} catch (error) {
		listFailure = NO_ANSWER;
		modelsError = scrub(
			`${NO_ANSWER} ${error instanceof Error ? error.message : ""}`.trim(),
			input.apiKey,
			input.extraHeaders,
		);
	}
	const model = input.model ?? models[0] ?? null;
	if (!model)
		return {
			status: listStatus ?? (listed ? "no_models" : "unreachable"),
			models,
			...(modelsError ? { modelsError } : {}),
			call: {
				ok: false,
				model: null,
				latencyMs: 0,
				error: listedPage
					? notAGateway(listedPage)
					: (listFailure ??
						`${modelsError ? `${modelsError.replace(/\.$/, "")}. ` : ""}Name a model to test the gateway with.`),
			},
		};
	const started = Date.now();
	try {
		const sent = await sendTestChat(
			fetchImpl,
			{ ...input, extraHeaders: input.extraHeaders ?? {} },
			model,
		);
		if ("refused" in sent)
			return {
				status: "unreachable",
				models,
				...(modelsError ? { modelsError } : {}),
				call: { ok: false, model, latencyMs: 0, error: short(sent.refused) },
				refused: true,
			};
		const { response } = sent;
		const latencyMs = Date.now() - started;
		const body = response.ok ? "" : await readGatewayError(response);
		const webPage = isWebPage(response, body);
		if (!response.ok || webPage) {
			if (!response.bodyUsed) await response.body?.cancel();
			const status = failedStatus(response.status, body);
			return {
				status,
				models,
				...(modelsError ? { modelsError } : {}),
				call: {
					ok: false,
					model,
					latencyMs,
					error: webPage
						? notAGateway(response.status)
						: scrub(
								`${gatewayFailure(response.status, model, body)} ${vendorMessage(body) ?? body}`.trim(),
								input.apiKey,
								input.extraHeaders,
							),
				},
			};
		}
		if (!response.bodyUsed) await response.body?.cancel();
		return {
			status: listed && models.length === 0 ? "no_models" : "ok",
			models,
			...(modelsError ? { modelsError } : {}),
			call: { ok: true, model, latencyMs },
		};
	} catch (error) {
		return {
			status: "unreachable",
			models,
			...(modelsError ? { modelsError } : {}),
			call: {
				ok: false,
				model,
				latencyMs: Date.now() - started,
				error: scrub(
					`${NO_ANSWER} ${error instanceof Error ? error.message : ""}`.trim(),
					input.apiKey,
					input.extraHeaders,
				),
			},
		};
	}
}
