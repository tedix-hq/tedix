import { ORPCError, ResponseError } from "@orpc/client";
import { POPPY_SCOPES } from "@tedix/api-contract/schemas/personal-agent-session";
import { getApiClient } from "./lib/api-client";
import { declaredPoppyExtensions } from "./poppy-extensions";
import { poppyAccessError, poppyAccessToken } from "./personal-agent-session";

/** The API checks Poppy credentials before forwarding verified identity to runtime. */
export async function handlePersonalAgentConversations(input: {
	request: Request;
	appId: string;
	organizationId: string;
	env: CloudflareEnv;
	onVerifiedClientId?: (clientId: string) => void;
}) {
	const { request, appId, organizationId, env } = input;
	const headers = { "Cache-Control": "private, no-store" };
	if (!["POST", "GET"].includes(request.method))
		return new Response(null, {
			status: 405,
			headers: { ...headers, Allow: "GET, POST" },
		});
	let body;
	if (request.method === "POST") {
		if (
			request.headers.get("Content-Type")?.split(";")[0]?.trim() !==
			"application/json"
		)
			return Response.json(
				{ error: "invalid_request" },
				{ status: 400, headers },
			);
		try {
			const reader = request.body?.getReader();
			if (!reader) throw new Error("Missing body");
			let size = 0;
			const chunks: Uint8Array[] = [];
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					size += value.byteLength;
					if (size > 32768) throw new Error("Body too large");
					chunks.push(value);
				}
			} finally {
				await reader.cancel();
				reader.releaseLock();
			}
			const bytes = new Uint8Array(size);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
			body = JSON.parse(new TextDecoder().decode(bytes));
		} catch {
			return Response.json(
				{ error: "invalid_request" },
				{ status: 400, headers },
			);
		}
	}
	const token = request.headers.get("Poppy-Session");
	const version = request.headers.get("Poppy-Version");
	const accessToken = poppyAccessToken(request.headers);
	const extensions = declaredPoppyExtensions(request.headers).filter(
		(name) => name !== "operations",
	);
	try {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
			orgId: organizationId,
		});
		const result = await client.osTenant.personalAgentConversation({
			organizationId,
			appId,
			url: request.url,
			method: request.method,
			sessionToken: token && token.length <= 16384 ? token : null,
			version: version && version.length <= 32 ? version : null,
			...(accessToken !== undefined ? { accessToken } : {}),
			...(body !== undefined ? { body } : {}),
			...(extensions.length ? { extensions } : {}),
		});
		if (result.identity) input.onVerifiedClientId?.(result.identity.clientId);
		if (
			result.body &&
			typeof result.body === "object" &&
			"error" in result.body
		) {
			if (result.httpStatus === 401 && result.body.error === "invalid_token")
				return poppyAccessError("invalid_token");
			if (
				result.httpStatus === 403 &&
				result.body.error === "insufficient_scope"
			)
				return poppyAccessError(
					"insufficient_scope",
					request.method === "GET"
						? POPPY_SCOPES.readConversation
						: POPPY_SCOPES.writeConversation,
				);
		}
		return Response.json(result.body, {
			status: result.httpStatus,
			headers: {
				...headers,
				...(result.httpStatus === 429 ? { "Retry-After": "60" } : {}),
			},
		});
	} catch (error) {
		if (
			error instanceof ORPCError &&
			error.cause instanceof ResponseError &&
			error.cause.response.status >= 400 &&
			error.cause.response.status < 500
		)
			return Response.json(
				{ error: "invalid_request" },
				{ status: 400, headers },
			);
		return Response.json({ error: "unavailable" }, { status: 503, headers });
	}
}
