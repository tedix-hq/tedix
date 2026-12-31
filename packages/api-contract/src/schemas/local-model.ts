import { ollamaChatRequest, ollamaChatResponse } from "../utils/ollama-chat";
import { buildModelRef } from "./model-catalog";

export interface LocalModelEnv {
	ENVIRONMENT?: string;
	TEDIX_LOCAL_DEMO_ENABLED?: string;
	TEDIX_LOCAL_INFERENCE_BACKEND?: string;
	TEDIX_LOCAL_MODEL_BASE_URL?: string;
	TEDIX_LOCAL_MODEL_IDS?: string;
	TEDIX_LOCAL_MODEL_API_KEY?: string;
}

export function localModelUrl(value: string | undefined): URL | null {
	const url = value ? URL.parse(value) : null;
	return url &&
		["http:", "https:"].includes(url.protocol) &&
		["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash
		? url
		: null;
}

export function localModelRef(id: string): string {
	return buildModelRef("local-openai", id);
}

export function localModelConfig(env: LocalModelEnv) {
	if (
		env.ENVIRONMENT !== "development" ||
		env.TEDIX_LOCAL_DEMO_ENABLED !== "true" ||
		env.TEDIX_LOCAL_INFERENCE_BACKEND !== "local"
	)
		return null;
	const url = localModelUrl(env.TEDIX_LOCAL_MODEL_BASE_URL?.trim());
	const ids = [
		...new Set(env.TEDIX_LOCAL_MODEL_IDS?.split(",").map((id) => id.trim())),
	];
	if (
		!url ||
		ids.length === 0 ||
		ids.length > 256 ||
		ids.some((id) => !id || id.length > 300 || /[\x00-\x1f\x7f]/.test(id))
	)
		return null;
	return {
		baseUrl: url.href.replace(/\/+$/, ""),
		ids,
		apiKey: env.TEDIX_LOCAL_MODEL_API_KEY?.trim(),
	};
}

/** Why a model on this computer did not finish an answer. */
export type LocalModelFailure =
	| { kind: "unreachable" | "slow" | "cut_off" }
	| { kind: "refused" | "busy"; reason: string };

const LOCAL_MODEL_FAILED = "The model on this computer ";
/** A large model on a small computer reads a long request for minutes. */
const LOCAL_MODEL_WAIT_MINUTES = 10;

/**
 * What the person reads when their own model fails. A server's own reason is
 * kept: nobody else can look it up. "Overloaded" is what the chat agent
 * retries; the other failures stay until the person changes something.
 */
export function localModelFailedText(failure: LocalModelFailure): string {
	const said = {
		unreachable: () =>
			"cannot be reached. Check that the app that runs it, such as Ollama or LM Studio, is open. Then try again.",
		slow: () =>
			`did not start to answer within ${LOCAL_MODEL_WAIT_MINUTES} minutes. Choose a smaller model or start a new chat.`,
		cut_off: () =>
			"stopped in the middle of its answer. Check that the app that runs it is still open.",
		refused: (reason: string) =>
			`reported an error, so this reply stopped. Try again, or choose another model. It said: “${reason}”`,
		busy: (reason: string) =>
			`is still loading or overloaded: “${reason}” Wait a moment, then try again.`,
	}[failure.kind];
	return LOCAL_MODEL_FAILED + said("reason" in failure ? failure.reason : "");
}

export function isLocalModelFailedText(text: string): boolean {
	return text.startsWith(LOCAL_MODEL_FAILED);
}

/** The reason in an OpenAI-compatible error answer, or its status. */
export async function localModelRefusal(
	response: Response,
): Promise<LocalModelFailure> {
	const body = (await response.text().catch(() => "")).trim();
	let reason = body;
	try {
		const { error } = JSON.parse(body) as { error?: unknown };
		if (typeof error === "string") reason = error;
		else if (error && typeof error === "object" && "message" in error)
			reason = String(error.message);
	} catch {
		if (body.startsWith("<")) reason = "";
	}
	return {
		kind:
			response.status === 503 || response.status === 429 ? "busy" : "refused",
		reason: reason.slice(0, 300) || `HTTP ${response.status}`,
	};
}

/** Which servers are Ollama; one that did not answer is asked again. */
const ollamaServers = new Map<string, boolean>();

async function isOllama(
	baseUrl: string,
	signal: AbortSignal,
): Promise<boolean> {
	const known = ollamaServers.get(baseUrl);
	if (known !== undefined) return known;
	if (!baseUrl.endsWith("/v1")) return false;
	try {
		const response = await fetch(new URL("/api/version", baseUrl), {
			redirect: "manual",
			signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
		});
		const body = (await response.json().catch(() => null)) as {
			version?: unknown;
		} | null;
		const ollama = response.ok && typeof body?.version === "string";
		ollamaServers.set(baseUrl, ollama);
		return ollama;
	} catch {
		return false;
	}
}

/** The model to name to someone who has none that can do tasks. */
export const SUGGESTED_LOCAL_MODEL = "qwen3:4b-instruct";

/**
 * Whether a model can look at pictures and call tools, from the server that
 * runs it. Ollama refuses tools for a model without them. Other servers take
 * them for every model, and only LM Studio says which ones see pictures.
 */
export async function localModelAbilities(
	baseUrl: string,
	id: string,
	apiKey?: string,
): Promise<{ pictures: boolean; tools: boolean }> {
	const signal = AbortSignal.timeout(3_000);
	const ollama = await isOllama(baseUrl, signal);
	const response = await (
		ollama
			? fetch(new URL("/api/show", baseUrl), {
					method: "POST",
					body: JSON.stringify({ model: id }),
					redirect: "manual",
					signal,
				})
			: fetch(new URL(`/api/v0/models/${encodeURIComponent(id)}`, baseUrl), {
					headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
					redirect: "manual",
					signal,
				})
	).catch(() => null);
	const body = (await response?.json().catch(() => null)) as {
		capabilities?: unknown;
		type?: unknown;
	} | null;
	const can = Array.isArray(body?.capabilities) ? body.capabilities : null;
	return {
		pictures: can?.includes("vision") || body?.type === "vlm",
		tools: !ollama || !can || can.includes("tools"),
	};
}

/** Keep both SDKs on the exact completion endpoint and reject redirects. */
export function localModelFetch(
	baseUrl: string,
	apiKey?: string,
	beforeSend?: (request: Request) => Promise<void>,
) {
	return async (input: string | URL | Request, init?: RequestInit) => {
		const request =
			input instanceof Request
				? new Request(input, init)
				: new Request(String(input), init);
		if (
			request.url !== `${baseUrl}/chat/completions` ||
			request.method !== "POST"
		)
			throw new Error("Unexpected local model request");
		if (apiKey) request.headers.set("authorization", `Bearer ${apiKey}`);
		else request.headers.delete("authorization");
		await beforeSend?.(request);

		const timeout = AbortSignal.timeout(LOCAL_MODEL_WAIT_MINUTES * 60_000);
		const signal = AbortSignal.any([request.signal, timeout]);
		signal.throwIfAborted();
		const send = async () => {
			if (!(await isOllama(baseUrl, signal)))
				return fetch(request, { redirect: "manual", signal });
			const ollama = ollamaChatRequest(await request.json());
			const response = await fetch(new URL("/api/chat", baseUrl), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(ollama),
				redirect: "manual",
				signal,
			});
			return ollamaChatResponse(response, ollama.stream === true);
		};

		// Bound the wait even if fetch never settles after being aborted.
		let onAbort!: () => void;
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		let response: Response;
		try {
			response = await Promise.race([send(), aborted]);
		} catch (error) {
			if (timeout.aborted && signal.reason === timeout.reason) {
				throw new Error(localModelFailedText({ kind: "slow" }), {
					cause: timeout.reason,
				});
			}
			throw error;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}

		if (response.status >= 300 && response.status < 400) {
			await response.body?.cancel();
			throw new Error("The local model server redirected the request");
		}
		return response;
	};
}

/** The offered models on this computer that can chat but not call tools. */
export async function chatOnlyModelRefs(env: LocalModelEnv): Promise<string[]> {
	const config = localModelConfig(env);
	if (!config) return [];
	const abilities = await Promise.all(
		config.ids.map((id) =>
			localModelAbilities(config.baseUrl, id, config.apiKey),
		),
	);
	return config.ids
		.filter((_, index) => !abilities[index]!.tools)
		.map(localModelRef);
}
