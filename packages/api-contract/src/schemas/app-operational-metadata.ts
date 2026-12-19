import * as z from "zod";
import { AppSchema } from "./app";
import { AppBrandingSchema } from "./app-content-config";
import { AppIdParamSchema } from "./common";

const GatewaySummarySchema = z.object({
	id: z.uuid(),
	name: z.string(),
	slug: z.string(),
});

export const AppGatewayMembershipOutputSchema = z.object({
	gateway: GatewaySummarySchema.nullable().describe(
		"Null when the organization has no unified gateway.",
	),
	enabled: z.boolean(),
	unavailableReason: z
		.string()
		.nullable()
		.describe("Null when this installed app can be added to the gateway."),
});

export const AppGatewayMembershipsOutputSchema = z.object({
	gateway: GatewaySummarySchema.nullable().describe(
		"Null until this organization provisions a unified gateway.",
	),
	memberships: z.array(z.object({ appId: z.uuid(), enabled: z.boolean() })),
});

export const RefreshAppBrandingInputSchema = AppIdParamSchema.extend({
	url: z.url().optional(),
	proxy: z.enum(["basic", "stealth", "auto"]).optional(),
});

export const RefreshAppBrandingOutputSchema = z.object({
	success: z.literal(true),
	app: AppSchema,
	branding: AppBrandingSchema.nullable(),
	brandingExtractedAt: z.string().datetime().nullable(),
});

export const AppScopeManifestOutputSchema = z.object({
	serverUrl: z.string(),
	descopeResourceId: z.string(),
	toolScopes: z.array(
		z.object({
			scope: z.string(),
			description: z.string(),
			toolName: z.string(),
			requiresConsent: z.boolean(),
		}),
	),
	platformScopes: z.array(z.string()),
	complete: z.boolean(),
	unclassifiedTools: z.array(z.string()),
	generatedAt: z.string(),
});

export const AppIntegrationsOutputSchema = z.object({
	tools: z.array(
		z.object({
			id: z.string(),
			toolId: z.string(),
			title: z.string(),
			description: z.string().nullable(),
			enabled: z.boolean(),
			widgetKey: z.string().nullable(),
			sortOrder: z.number(),
		}),
	),
	adapters: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			adapterType: z.string(),
			enabled: z.boolean(),
			priority: z.number(),
		}),
	),
	secrets: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			hint: z.string().nullable(),
			createdAt: z.string().datetime(),
		}),
	),
	capabilities: z
		.object({
			searchListings: z.boolean().optional(),
			searchContent: z.boolean().optional(),
			cartManagement: z.boolean().optional(),
			wishlistManagement: z.boolean().optional(),
			productRecommendations: z.boolean().optional(),
			storeLocator: z.boolean().optional(),
			orderTracking: z.boolean().optional(),
		})
		.passthrough()
		.nullable(),
});
