/** Audit of connection provider settings against upstream metadata. */

import * as z from "zod";
import { JsonValueSchema } from "./common";
import { ConnectionProviderRegistrationProvenanceSchema } from "./connection-provider-config";

export const AuditConnectionProviderSettingsInputSchema = z
	.object({
		/** Fetch MCP/OAuth metadata and compare live Descope settings to upstream provider metadata. */
		checkDiscovery: z.boolean().default(true).optional(),
		/** Include providers that are not currently referenced by this org's apps/tools. */
		includeUnreferenced: z.boolean().default(true).optional(),
	})
	.optional();

export const ConnectionProviderAuditIssueSchema = z.object({
	severity: z.enum(["critical", "warning", "info"]),
	code: z.string(),
	appId: z.string(),
	message: z.string(),
	details: z.record(z.string(), JsonValueSchema).optional(),
});

export type ConnectionProviderAuditIssue = z.infer<
	typeof ConnectionProviderAuditIssueSchema
>;

export const ConnectionProviderAuditAppSchema = z.object({
	appId: z.string(),
	name: z.string(),
	appType: z.string().nullable(),
	connectionType: z.enum(["oauth", "api_key"]),
	referencedByOrg: z.boolean(),
	logoKind: z.enum(["data", "url", "missing", "invalid"]),
	tokenScope: z.enum(["tenant", "user"]),
	supportedScopes: z.array(z.enum(["tenant", "user"])),
	recommendedScope: z.enum(["tenant", "user"]),
	settings: z.object({
		registrationMode: z
			.enum(["cimd", "dcr", "pre_registered", "invalid"])
			.nullable()
			.describe(
				"Observed OAuth client registration mode; null for API-key providers.",
			),
		useDcr: z.boolean().nullable(),
		dcrUrl: z.string().nullable(),
		hasClientId: z.boolean(),
		authorizationUrl: z.string().nullable(),
		tokenUrl: z.string().nullable(),
		revocationUrl: z.string().nullable(),
		pkce: z.boolean().nullable(),
		defaultScopes: z.array(z.string()),
		resourceParameter: z.string().nullable(),
		tokenResourceParameter: z.string().nullable(),
		registrationProvenance:
			ConnectionProviderRegistrationProvenanceSchema.nullable(),
		dcrReviewBy: z.string().nullable(),
	}),
	discovery: z
		.object({
			protectedResourceMetadataUrl: z.string().nullable(),
			authorizationServerMetadataUrl: z.string().nullable(),
			resource: z.string().nullable(),
			authorizationServer: z.string().nullable(),
			authorizationUrl: z.string().nullable(),
			tokenUrl: z.string().nullable(),
			revocationUrl: z.string().nullable(),
			dcrUrl: z.string().nullable(),
			clientIdMetadataDocumentSupported: z.boolean(),
			scopesSupported: z.array(z.string()),
			authorizationServerScopesSupported: z.array(z.string()),
			codeChallengeMethodsSupported: z.array(z.string()),
			tokenEndpointAuthMethodsSupported: z.array(z.string()),
			error: z.string().nullable(),
		})
		.nullable(),
	issues: z.array(ConnectionProviderAuditIssueSchema),
});

export const AuditConnectionProviderSettingsOutputSchema = z.object({
	checkedAt: z.string(),
	summary: z.object({
		total: z.number(),
		oauth: z.number(),
		apiKey: z.number(),
		critical: z.number(),
		warning: z.number(),
		info: z.number(),
		ok: z.number(),
	}),
	issues: z.array(ConnectionProviderAuditIssueSchema),
	apps: z.array(ConnectionProviderAuditAppSchema),
});

export type AuditConnectionProviderSettingsInput = z.infer<
	typeof AuditConnectionProviderSettingsInputSchema
>;
export type AuditConnectionProviderSettingsOutput = z.infer<
	typeof AuditConnectionProviderSettingsOutputSchema
>;
