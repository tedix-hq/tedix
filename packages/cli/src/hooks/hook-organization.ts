import { McpNativeContextSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { unwrapToolResult } from "../home-client-request";
import type { ReadJson } from "./cli-json-read";
import { UUID } from "./hook-identifiers";
import { isObject } from "./hook-json";

export const ORGANIZATION_PROBE = '{"name":"get_info","arguments":{}}';

/** Read authenticated context through the caller's already-selected gateway. */
export async function readOrganizationContext(
	read: ReadJson,
	command: string[],
	timeoutMs: number,
): Promise<{ organizationId: string }> {
	const info = unwrapToolResult(
		await read(
			[...command, "mcp", "call", "tools/call", "--params", ORGANIZATION_PROBE],
			timeoutMs,
		),
		"get_info",
	);
	if (!isObject(info)) throw new Error("missing live organization");
	const context = McpNativeContextSchema.parse(info.nativeContext);
	if (!UUID.test(context.organizationId))
		throw new Error("missing live organization");
	return { organizationId: context.organizationId };
}
