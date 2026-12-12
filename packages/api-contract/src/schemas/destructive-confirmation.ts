import * as z from "zod";

export const StatelessDestructiveConfirmationShape = {
	confirmDestructive: z
		.boolean()
		.optional()
		.describe(
			"Explicit confirmation for stateless MCP clients that cannot answer form elicitation",
		),
} as const;

export function destructiveAuditReason(description: string) {
	return z.string().min(1).max(4000).optional().describe(description);
}
