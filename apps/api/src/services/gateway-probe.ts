import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { applyGatewayKey } from "@tedix/workers-ai/customer-gateway";
import type { z } from "zod";
import type { testRunnerGatewayResultSchema } from "@tedix/api-contract/schemas/runner-provider-io";

export type GatewayProbeResult = z.infer<typeof testRunnerGatewayResultSchema>;

const PROBE_TIMEOUT_MS = 20_000;

type Status = GatewayProbeResult["status"];

const tinyChat = (model: string) => ({
	model,
	messages: [{ role: "user", content: "Reply with the word ok." }],
	max_tokens: 16,
});

/** 401/403 mean the key is refused; anything else that fails means no usable answer. */
const failedStatus = (http: number): Status =>
	http === 401 || http === 403 ? "auth_failed" : "unreachable";

const short = (text: string) => text.replace(/\s+/g, " ").slice(0, 300);

/** Never echo the key, even when a gateway reflects its request. */
const scrub = (text: string, apiKey: string) =>
	apiKey ? short(text.split(apiKey).join("[key]")) : short(text);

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

/** A scheduled check makes one request using the saved gateway's chat headers. */
export async function probeGatewayConnection(input: {
	baseUrl: string;
	apiKey: string;
	extraHeaders: Readonly<Record<string, string>>;
	model?: string;
	fetchImpl?: typeof fetch;
}): Promise<boolean> {
	const { baseUrl, apiKey, model, fetchImpl = fetch } = input;
	if (modelRouteTargetBlockReason(baseUrl)) return false;
	try {
		const response = await send(
			fetchImpl,
			model ? `${baseUrl}/chat/completions` : `${baseUrl}/models`,
			apiKey,
			input.extraHeaders,
			model ? tinyChat(model) : undefined,
		);
		if (response.ok && !model) {
			const body = (await response.json()) as { data?: unknown };
			return Array.isArray(body.data) && body.data.length > 0;
		}
		await response.body?.cancel();
		return response.ok;
	} catch {
		return false;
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
	fetchImpl?: typeof fetch;
}): Promise<GatewayProbeResult> {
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
	try {
		const response = await send(
			fetchImpl,
			`${input.baseUrl}/models`,
			input.apiKey,
			input.extraHeaders ?? {},
		);
		if (response.ok) {
			const body = (await response.json()) as {
				data?: Array<{ id?: unknown }>;
			};
			models = (body.data ?? [])
				.map((entry) => entry.id)
				.filter((id): id is string => typeof id === "string" && id.length > 0)
				.slice(0, 500);
			listed = true;
		} else {
			modelsError = `The gateway has no model list (HTTP ${response.status})`;
			if (failedStatus(response.status) === "auth_failed")
				listStatus = "auth_failed";
		}
	} catch (error) {
		modelsError = scrub(
			error instanceof Error ? error.message : "Model list failed",
			input.apiKey,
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
				error: "Name a model to test the gateway with",
			},
		};
	const started = Date.now();
	try {
		const response = await send(
			fetchImpl,
			`${input.baseUrl}/chat/completions`,
			input.apiKey,
			input.extraHeaders ?? {},
			tinyChat(model),
		);
		const latencyMs = Date.now() - started;
		if (!response.ok)
			return {
				status: failedStatus(response.status),
				models,
				...(modelsError ? { modelsError } : {}),
				call: {
					ok: false,
					model,
					latencyMs,
					error: scrub(
						`HTTP ${response.status}: ${await response.text()}`,
						input.apiKey,
					),
				},
			};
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
					error instanceof Error ? error.message : "Call failed",
					input.apiKey,
				),
			},
		};
	}
}
