import { isRecord } from "@tedix/api-contract/utils/is-record";
import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { rpcError, type CorsOptions } from "./transport-protocol";

/**
 * Read at most the MCP body limit before parsing or dispatch. Callers that
 * need the original stream intact should pass a clone.
 */
export async function readBoundedRequestBody(
	request: Pick<Request, "headers" | "body">,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
	if (
		Number(request.headers.get("content-length")) > MCP_REQUEST_BODY_MAX_BYTES
	) {
		return { tooLarge: true };
	}
	if (!request.body) return { tooLarge: false, text: "" };
	const reader = request.body.getReader();
	const decoder = new TextDecoder();
	let received = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			received += value.byteLength;
			if (received > MCP_REQUEST_BODY_MAX_BYTES) {
				// Cancelling a cloned (teed) branch can wait for the original
				// body, which remains unread until routing finishes.
				void reader.cancel().catch(() => {});
				return { tooLarge: true };
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	return { tooLarge: false, text: text + decoder.decode() };
}

/**
 * Parse a clone of the request body as JSON through the bounded reader. Throws
 * when the body is too large or not valid JSON, like `request.json()` does for
 * a malformed body.
 */
export async function readBoundedJson(request: Request): Promise<unknown> {
	const body = await readBoundedRequestBody(request.clone());
	if (body.tooLarge) throw new Error("MCP request body too large");
	return JSON.parse(body.text);
}

export function requestBodyTooLargeResponse(
	cors: CorsOptions | undefined,
): Response {
	return rpcError(
		413,
		-32_000,
		`Payload Too Large: Request body must not exceed ${MCP_REQUEST_BODY_MAX_BYTES} bytes`,
		cors,
	);
}

/**
 * Whether this POST carries a single JSON-RPC message that Tedix answers
 * before the SDK engine: `server/discover` or `subscriptions/listen`.
 */
export async function classifyTransportOwnedPost(
	request: Request,
): Promise<"discover" | "subscriptions-listen" | "other" | "too-large"> {
	try {
		const body = await readBoundedRequestBody(request.clone());
		if (body.tooLarge) return "too-large";
		const raw: unknown = JSON.parse(body.text);
		if (!isRecord(raw)) return "other";
		if (raw.method === "server/discover") return "discover";
		if (raw.method === "subscriptions/listen") {
			return "subscriptions-listen";
		}
		return "other";
	} catch {
		return "other";
	}
}
