import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	ToolExecutionTaskSupport,
	ToolIcon,
	ToolInputJsonSchema,
	ToolJsonSchema,
} from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { appTools } from "../../schema/tools";

/**
 * Key-collation contract: object keys sort by default UTF-16 codepoint order
 * (`Array.prototype.sort()`). Feeds `catalogMcpToolSourceHash` — a PERSISTED
 * source digest — so changing the collation (or "unifying" with the
 * localeCompare-sorted `canonicalJson` in
 * `@tedix/tedi-codemode-core/failure-budget`) would invalidate every stored
 * hash and force spurious tool re-syncs. Do not unify.
 */
function canonicalJson(value: unknown): string {
	return JSON.stringify(sortJson(value ?? null));
}

function sortJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortJson);
	if (!isRecord(value)) return value ?? null;

	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, sortJson(value[key])]),
	);
}

export function jsonEqual(left: unknown, right: unknown): boolean {
	return canonicalJson(left) === canonicalJson(right);
}

async function sha256Json(value: unknown): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson(value));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(digest)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export function catalogMcpToolSourceRef(
	catalogAppId: string,
	toolName: string,
): string {
	return `${catalogAppId}:${toolName}`;
}

export function ownsCatalogMcpTool(
	tool: typeof appTools.$inferSelect,
	catalogAppId: string,
): boolean {
	const config = (tool.config as Record<string, unknown> | null) ?? {};
	const expectedSourceRef = catalogMcpToolSourceRef(catalogAppId, tool.toolId);
	return (
		config.transport === "mcp" &&
		(config.mcpServerId === catalogAppId ||
			tool.schemaSourceRef === expectedSourceRef)
	);
}

export async function catalogMcpToolSourceHash(input: {
	toolName: string;
	title: string | null;
	description: string | null;
	inputSchema: ToolInputJsonSchema;
	outputSchema: ToolJsonSchema | null;
	icons: ToolIcon[] | null;
	executionTaskSupport: ToolExecutionTaskSupport | null;
	annotations: ToolAnnotations | null;
	meta: Record<string, unknown> | null;
}): Promise<string> {
	return sha256Json(input);
}
