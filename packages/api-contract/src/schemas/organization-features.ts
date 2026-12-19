import * as z from "zod";

export const OrganizationFeaturesSchema = z.object({
	maxApps: z.number().optional(),
	maxCmsSites: z.number().int().min(0).optional(),
	maxTeamMembers: z.number().optional(),
	customDomain: z.boolean().optional(),
	sso: z.boolean().optional(),
	apiAccess: z.boolean().optional(),
	prioritySupport: z.boolean().optional(),
	advancedAnalytics: z.boolean().optional(),
	whiteLabel: z.boolean().optional(),
	os: z
		.boolean()
		.optional()
		.describe(
			"Whether the organization is provisioned on its canonical {slug}.os.tedix.dev origin.",
		),
});
export type OrganizationFeatures = z.infer<typeof OrganizationFeaturesSchema>;
