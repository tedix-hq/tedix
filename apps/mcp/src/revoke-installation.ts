import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { RevokeMcpInstallationInputSchema } from "@tedix/api-contract/schemas/mcp-grant";

const CLIENT_MESSAGES: Record<number, string> = {
	400: "This request is not valid.",
	401: "This agent's sign-in could not be verified.",
	404: "This agent's connection was not found.",
};

function failure(status: number, error = "This request was refused.") {
	return Response.json(
		{ error },
		{ status, headers: { "Cache-Control": "no-store" } },
	);
}

/** Possession of a signed installation token permits ending only that installation. */
export async function revokeInstallation(
	request: Request,
	env: CloudflareEnv,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (!request.headers.get("Content-Type")?.startsWith("application/json"))
		return new Response(null, { status: 415 });
	const reader = request.body?.getReader();
	if (!reader) return new Response(null, { status: 400 });
	let text = "";
	let size = 0;
	const decoder = new TextDecoder();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 80_000) {
				await reader.cancel();
				return new Response(null, { status: 413 });
			}
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return failure(400, "This request is not valid.");
		}
		const parsed = RevokeMcpInstallationInputSchema.safeParse({
			...(body && typeof body === "object" ? body : {}),
			resourceUrl: new URL("/mcp", request.url).href,
		});
		if (!parsed.success) return failure(400, "This request is not valid.");
		const input = parsed.data;
		const result = await callRpc<{ revoked: true }>(
			"organizations/revokeMcpInstallation",
			input,
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: { "X-Service-Binding": "true" },
			},
		);
		return Response.json(result, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		if (
			error instanceof RpcCallError &&
			error.status >= 400 &&
			error.status < 500
		)
			return failure(error.status, CLIENT_MESSAGES[error.status]);
		return failure(
			503,
			"Could not end this agent's sign-in. Try Remove again.",
		);
	} finally {
		reader.releaseLock();
	}
}
