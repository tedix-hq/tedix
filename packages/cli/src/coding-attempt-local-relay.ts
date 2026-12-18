import { randomUUID } from "node:crypto";
import type { RelayCredential } from "./own-key-credential";

/**
 * A persistent model process opens its native thread before Tedix can admit it.
 * Give it a loopback endpoint then bind the upstream credential after admission.
 */
export function openCodingAttemptLocalRelay(model: string) {
	const apiKey = randomUUID();
	let upstream: RelayCredential | undefined;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.headers.get("authorization") !== `Bearer ${apiKey}`)
				return new Response(null, { status: 401 });
			if (!upstream) return new Response(null, { status: 503 });
			const path = new URL(request.url).pathname;
			if (
				!(path === "/v1/responses" && request.method === "POST") &&
				!(path === "/v1/models" && request.method === "GET")
			)
				return new Response(null, { status: 404 });
			try {
				return await fetch(`${upstream.baseUrl}${path.slice("/v1".length)}`, {
					method: request.method,
					body: request.body,
					headers: {
						authorization: `Bearer ${upstream.apiKey}`,
						"content-type": "application/json",
					},
					signal: request.signal,
					redirect: "error",
				});
			} catch {
				return new Response(null, { status: 502 });
			}
		},
	});
	const local: RelayCredential = {
		vendor: "openai",
		model,
		baseUrl: new URL("/v1", server.url).href,
		apiKey,
	};
	return {
		local,
		bind(credential: RelayCredential) {
			upstream = credential;
		},
		close() {
			upstream = undefined;
			void server.stop(true);
		},
	};
}
