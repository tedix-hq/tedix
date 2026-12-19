import * as z from "zod";

export const TenantMcpBindingSchema = z.object({
	sourceAppId: z.string().min(1),
	organizationId: z.string().min(1),
	endpoint: z.url(),
	providerId: z.string().min(1),
});
export type TenantMcpBinding = z.infer<typeof TenantMcpBindingSchema>;
