import { z } from "zod";

export const EmbeddedUsageAttributionSchema = z.object({
	appId: z.uuid(),
	appName: z.string().min(1).max(200).nullable(),
	userId: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
	conversationId: z.string().min(1).max(300),
});

export type EmbeddedUsageAttribution = z.infer<
	typeof EmbeddedUsageAttributionSchema
>;
