import * as z from "zod";

/**
 * SSO Setup Suite (S4) configuration — mirrors @descope/node-sdk
 * `SSOSetupSuiteSettings` (added in 2.5.0).
 *
 * Fields control which pieces of the self-service S4 portal are exposed
 * to the customer's IT admin when they configure their IdP.
 */
export const SsoSetupDisabledFeaturesSchema = z.object({
	saml: z.boolean().optional(),
	oidc: z.boolean().optional(),
	scim: z.boolean().optional(),
	ssoDomains: z.boolean().optional(),
	groupMapping: z.boolean().optional(),
});
export type SsoSetupDisabledFeatures = z.infer<
	typeof SsoSetupDisabledFeaturesSchema
>;

export const SsoSetupSuiteSettingsSchema = z.object({
	enabled: z.boolean().optional(),
	styleId: z.string().optional(),
	disabledFeatures: SsoSetupDisabledFeaturesSchema.optional(),
});
export type SsoSetupSuiteSettings = z.infer<typeof SsoSetupSuiteSettingsSchema>;

/**
 * SSO status surfaced to the OS admin UI. `enabled` reflects whether S4 is
 * turned on for the tenant; `authType` is the connection type the
 * customer has actually wired up via the S4 portal (or null if no IdP yet).
 */
export const SsoStatusSchema = z.object({
	enabled: z.boolean(),
	authType: z.enum(["none", "saml", "oidc"]).nullable(),
	disabledFeatures: SsoSetupDisabledFeaturesSchema.nullable(),
	styleId: z.string().nullable(),
});
export type SsoStatus = z.infer<typeof SsoStatusSchema>;
