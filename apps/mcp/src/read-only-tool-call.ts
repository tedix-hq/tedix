import { isReadOnlyTediToolId } from "./mcp/aggregate-tedis";
import type { ResolvedApp } from "./resolution";

const MAX_BODY_CHARS = 1_000_000;

/**
 * True only for a single JSON-RPC `tools/call` naming a tool known to be a
 * read: an app tool recorded as `read`, or an aggregate tedi tool declared
 * read-only. Batches, unreadable bodies and unknown tools are not reads.
 */
export async function isReadOnlyToolCall(
	request: Request,
	app: ResolvedApp | null,
): Promise<boolean> {
	if (request.method !== "POST") return false;
	let message: unknown;
	try {
		const text = await request.clone().text();
		if (text.length > MAX_BODY_CHARS) return false;
		message = JSON.parse(text);
	} catch {
		return false;
	}
	const call = message as {
		method?: unknown;
		params?: { name?: unknown };
	} | null;
	const name = call?.params?.name;
	if (call?.method !== "tools/call" || typeof name !== "string") return false;
	const row = app?.tools.find((tool) => tool.toolId === name);
	if (row) return row.writeCapability === "read";
	return isReadOnlyTediToolId(name);
}
