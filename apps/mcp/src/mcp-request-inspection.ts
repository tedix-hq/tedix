import { readJsonRpcBody } from "./json-rpc-envelope";

export async function extractMcpToolCallName(
	request: Request,
): Promise<string | undefined> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (request.method !== "POST" || !contentType.includes("application/json")) {
		return undefined;
	}

	try {
		const body = (await readJsonRpcBody(request)) as {
			method?: string;
			params?: { name?: string };
		} | null;
		return body?.method === "tools/call" ? body.params?.name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * A JSON-RPC notification (no `id`) such as `notifications/roots/list_changed`.
 * Without a caller the gateway drops it, so it needs no OAuth challenge.
 */
export async function isJsonRpcNotification(
	request: Request,
): Promise<boolean> {
	const contentType = request.headers.get("Content-Type") ?? "";
	if (request.method !== "POST" || !contentType.includes("application/json"))
		return false;
	const body = await readJsonRpcBody(request);
	return (
		typeof body?.method === "string" &&
		body.method.startsWith("notifications/") &&
		!("id" in body)
	);
}
