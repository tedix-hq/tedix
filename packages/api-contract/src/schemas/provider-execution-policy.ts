import * as z from "zod";

/** Exact deployment-owned native Auto Router candidate header representation. */
const autoEntry = z
	.string()
	.regex(/^[a-zA-Z0-9@][a-zA-Z0-9@/_.:-]*$/)
	.refine((value) => value === value.trim());
export const AutoRoutingIdentitySchema = z
	.strictObject({
		version: z.literal(1),
		modality: z.enum(["text", "image"]),
		mode: z.enum(["unrestricted", "restricted"]),
		allowedProviders: z.array(autoEntry).min(1).nullable(),
		allowedModels: z.array(autoEntry).min(1).nullable(),
	})
	.superRefine((r, ctx) => {
		if (
			(r.mode === "unrestricted") !==
				(r.allowedProviders === null && r.allowedModels === null) ||
			(r.modality === "image" && r.allowedModels === null)
		)
			ctx.addIssue({
				code: "custom",
				message: "Inconsistent Auto routing restrictions",
			});
	});
export type AutoRoutingIdentity = z.infer<typeof AutoRoutingIdentitySchema>;

const policyHash = z.string().regex(/^[a-f0-9]{64}$/);

/** Immutable finite selection and its original window; no renewal on a retry. */
export const FiniteProviderExecutionPolicySchema = z
	.strictObject({
		authorizationId: z.uuid(),
		authorizationRequestHash: policyHash,
		revision: z.number().int().positive().safe(),
		exposureSetHash: policyHash,
		authorizedAt: z.iso.datetime(),
		sendBefore: z.iso.datetime(),
	})
	.refine((p) => Date.parse(p.sendBefore) > Date.parse(p.authorizedAt), {
		message: "Invalid original send window",
	});
export const AutoRouterExecutionPolicySchema = z.strictObject({
	kind: z.literal("auto_router_v1"),
	routing: AutoRoutingIdentitySchema,
	finite: FiniteProviderExecutionPolicySchema.nullable(),
});
export const ProviderExecutionPolicySchema = z.union([
	FiniteProviderExecutionPolicySchema,
	AutoRouterExecutionPolicySchema,
]);
export type ProviderExecutionPolicy = z.infer<
	typeof ProviderExecutionPolicySchema
>;
