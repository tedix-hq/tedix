import {
	PersonalAgentFeedbackSchema,
	POPPY_SCOPES,
} from "@tedix/api-contract/schemas/personal-agent-session";
import { serializeException } from "@tedix/worker-kit/logger";
import { getApiClient } from "./lib/api-client";
import { poppyAccessError, poppyAccessToken } from "./personal-agent-session";
import { handlePublicSkillIndex } from "./well-known-skill-index";

class FeedbackBodyTooLargeError extends Error {}

export async function handlePersonalAgentInterfaces(input: {
	request: Request;
	appId: string;
	organizationId: string;
	env: CloudflareEnv;
	onVerifiedClientId?: (clientId: string) => void;
}): Promise<Response> {
	const { request, appId, organizationId, env } = input;
	const url = new URL(request.url);
	const feedback = url.pathname.endsWith("/feedback");
	const headers = { "Cache-Control": "private, no-store" };
	if (request.method !== (feedback ? "POST" : "GET"))
		return new Response(null, {
			status: 405,
			headers: { ...headers, Allow: feedback ? "POST" : "GET" },
		});
	let report;
	if (feedback) {
		try {
			// Bound streamed bodies too; Content-Length is controlled by the caller.
			const reader = request.body?.getReader();
			if (!reader) throw new Error("Missing body");
			const chunks: Uint8Array[] = [];
			let size = 0;
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					size += value.byteLength;
					if (size > 32 * 1024) throw new FeedbackBodyTooLargeError();
					chunks.push(value);
				}
			} finally {
				await reader.cancel().catch(() => {});
				reader.releaseLock();
			}
			const bytes = new Uint8Array(size);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
			report = PersonalAgentFeedbackSchema.parse(
				JSON.parse(new TextDecoder().decode(bytes)),
			);
		} catch (error) {
			if (error instanceof FeedbackBodyTooLargeError)
				return Response.json(
					{ error: "payload_too_large" },
					{ status: 413, headers },
				);
			return Response.json(
				{ error: "invalid_request" },
				{ status: 400, headers },
			);
		}
	}
	const sessionToken = request.headers.get("Poppy-Session");
	const version = request.headers.get("Poppy-Version");
	const accessToken = poppyAccessToken(request.headers);
	let result;
	try {
		const client = getApiClient({
			serviceFetch: env.API_SERVICE,
			orgId: organizationId,
		});
		result = await client.osTenant.personalAgentInterfaces({
			organizationId,
			appId,
			url: request.url,
			method: request.method,
			sessionToken:
				sessionToken && sessionToken.length <= 16384 ? sessionToken : null,
			version: version && version.length <= 32 ? version : null,
			...(accessToken !== undefined ? { accessToken } : {}),
			...(report ? { report } : {}),
		});
	} catch (error) {
		console.error("poppy.interfaces.tenant_api_failed", {
			error: serializeException(error),
		});
		return Response.json({ error: "unavailable" }, { status: 503, headers });
	}
	if (result.identity) input.onVerifiedClientId?.(result.identity.clientId);
	if (result.status === "invalid_token") return poppyAccessError(result.status);
	if (result.status === "insufficient_scope")
		return poppyAccessError(
			result.status,
			feedback ? POPPY_SCOPES.feedback : POPPY_SCOPES.tasks,
		);
	if (result.status !== "accepted") {
		const status =
			result.status === "not_configured"
				? 404
				: result.status === "rate_limited"
					? 429
					: result.status === "unavailable"
						? 503
						: 400;
		return Response.json(
			{ error: result.status },
			{
				status,
				headers: {
					...headers,
					...(status === 429 ? { "Retry-After": "60" } : {}),
				},
			},
		);
	}
	if (feedback) return new Response(null, { status: 202, headers });
	const index = await handlePublicSkillIndex(url.hostname, env);
	if (!index.ok) return index;
	return Response.json(
		{
			excluded_tasks: result.excludedTasks ?? [],
			skill_index: await index.json(),
			...(result.feedbackEndpoint
				? { feedback: { endpoint: result.feedbackEndpoint } }
				: {}),
		},
		{ headers },
	);
}
