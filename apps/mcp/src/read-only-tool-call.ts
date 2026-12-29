import { readBoundedJson } from "@tedix/mcp-shared/transport-body";
import {
	NATIVE_CATALOG_TOOLS,
	servesNativeCatalog,
} from "./mcp/native-catalog-tools";
import type { ResolvedApp } from "./resolution-types";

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
		message = await readBoundedJson(request);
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
	if (
		app &&
		servesNativeCatalog(app.app.slug, app.metadata) &&
		NATIVE_CATALOG_TOOLS.some((tool) => tool.toolId === name)
	)
		return true;
	if (name.indexOf("__") <= 0) return false;
	const { isReadOnlyTediToolId } = await import("./mcp/aggregate-tedis");
	return isReadOnlyTediToolId(name);
}
