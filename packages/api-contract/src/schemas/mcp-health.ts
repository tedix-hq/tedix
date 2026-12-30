import * as z from "zod";

export const McpHealthToolInventorySchema = z.object({
	tools: z.array(
		z.object({
			name: z.string(),
			title: z.string().optional(),
			description: z.string().optional(),
			readOnly: z.boolean(),
		}),
	),
	truncated: z.boolean(),
});

export type McpHealthToolInventory = z.infer<
	typeof McpHealthToolInventorySchema
>;

/** Tedix authenticates the installed MCP host separately from provider sign-in. */
export function catalogMcpIsSignInFree(
	catalog:
		| {
				mcpEndpointNormalized?: string | null;
				authTypes?: readonly string[] | null;
		  }
		| null
		| undefined,
): boolean {
	return Boolean(
		catalog?.mcpEndpointNormalized &&
		catalog.authTypes?.length &&
		catalog.authTypes.every((type) => type === "NONE"),
	);
}
