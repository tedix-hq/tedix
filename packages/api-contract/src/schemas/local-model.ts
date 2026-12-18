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

		const timeout = AbortSignal.timeout(120_000);
		const signal = AbortSignal.any([request.signal, timeout]);
		signal.throwIfAborted();

		// Bound the wait even if fetch never settles after being aborted.
		let onAbort!: () => void;
		const aborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
		});
		let response: Response;
		try {
			response = await Promise.race([
				fetch(request, { redirect: "manual", signal }),
				aborted,
			]);
		} catch (error) {
			if (timeout.aborted && signal.reason === timeout.reason) {
				throw new Error(
					"The local model server did not respond within 120 seconds",
					{
						cause: timeout.reason,
					},
				);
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
