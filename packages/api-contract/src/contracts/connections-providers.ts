import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	AuditConnectionProviderSettingsInputSchema,
	AuditConnectionProviderSettingsOutputSchema,
} from "../schemas/connection-provider-audit";
import {
	ConnectionProviderConfigSchema,
	CreateProviderFromMcpInputSchema,
	CreateProviderFromMcpOutputSchema,
	RecordProviderRegistrationInputSchema,
	RecordProviderRegistrationOutputSchema,
} from "../schemas/connection-provider-config";
import { ConnectionProviderSchema } from "../schemas/connections";
import {
	destructiveAuditReason,
	StatelessDestructiveConfirmationShape,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export const connectionProvidersProcedures = {
	/**
	 * List available connection providers for the organization
	 * GET /connections/providers
	 */
	listProviders: oc
		.route({
			method: "GET",
			path: "/providers",
			summary: "List connection providers",
			description:
				"List all available OAuth connection providers configured for the organization",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(z.strictObject({}).optional())
		.output(
			z.object({
				data: z.array(ConnectionProviderSchema),
			}),
		),
	setProviderAccountMode: oc
		.route({
			method: "PUT",
			path: "/providers/{appId}/account-mode",
			summary: "Set provider account mode",
			description:
				"Choose whether owners may add one or several accounts for this provider in the organization.",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				appId: z.string().min(1),
				accountMode: z.enum(["single", "multiple"]),
			}),
		)
		.output(
			z.object({
				appId: z.string(),
				accountMode: z.enum(["single", "multiple"]),
			}),
		),

	/**
	 * Audit Descope outbound app settings against Tedix provider metadata and
	 * upstream MCP/OAuth discovery documents.
	 * GET /connections/providers/audit
	 */
	auditProviderSettings: oc
		.route({
			method: "GET",
			path: "/providers/audit",

			summary: "Audit connection provider settings",
			description:
				"Validate Descope outbound app settings against Tedix provider metadata and upstream MCP/OAuth discovery metadata.",
			mcp: { audience: "platform" },
		})
		.input(AuditConnectionProviderSettingsInputSchema)
		.output(AuditConnectionProviderSettingsOutputSchema),

	/**
	 * Record how an existing provider's OAuth client was obtained.
	 * POST /connections/providers/registration
	 */
	recordProviderRegistration: oc
		.route({
			method: "POST",
			path: "/providers/registration",

			summary: "Record a provider's OAuth client registration",
			description:
				"Platform operators record registration provenance, and for Dynamic Client Registration a reason and review date, for a provider provisioned before provenance was recorded. The live Descope app shape must agree; nothing is re-registered.",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(RecordProviderRegistrationInputSchema)
		.output(RecordProviderRegistrationOutputSchema),

	/**
	 * Create a new connection provider for the organization
	 * POST /connections/providers
	 */
	createProvider: oc
		.route({
			method: "POST",
			path: "/providers",
			summary: "Create connection provider",
			description:
				"Create a new OAuth or API key connection provider for the organization via Descope Outbound Apps",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(ConnectionProviderConfigSchema)
		.output(
			z.object({
				appId: z.string(),
				name: z.string(),
			}),
		),

	/**
	 * Create a Descope outbound app from an upstream MCP protected resource.
	 * POST /connections/providers/from-mcp
	 */
	createProviderFromMcp: oc
		.route({
			method: "POST",
			path: "/providers/from-mcp",
			summary: "Create connection provider from MCP endpoint",
			description:
				"Discover OAuth protected-resource and authorization-server metadata from an upstream MCP server, derive the DCR registration endpoint, and create a Descope outbound app.",
		})
		.input(CreateProviderFromMcpInputSchema)
		.output(CreateProviderFromMcpOutputSchema),

	/**
	 * Update non-secret Descope outbound app metadata and OAuth scope defaults.
	 * PATCH /connections/providers/{appId}/metadata
	 */
	updateProviderMetadata: oc
		.route({
			method: "PATCH",
			path: "/providers/{appId}/metadata",
			summary: "Update connection provider metadata",
			description:
				"Update display metadata or default OAuth scopes for an existing Descope outbound app without touching OAuth clients, DCR settings, or stored tokens.",
			mcp: { audience: "platform" },
		})
		.input(
			z
				.object({
					/** Descope outbound app ID */
					appId: z.string().min(1),
					/** Human-readable provider name */
					name: z.string().min(1).max(100).optional(),
					/** Provider description */
					description: z.string().max(254).optional(),
					/** Provider logo URL, or null to remove it */
					logo: z.url().nullable().optional(),
					/** Default OAuth scopes requested by Descope consent */
					defaultScopes: z.array(z.string().min(1)).optional(),
				})
				.refine(
					(input) =>
						input.name !== undefined ||
						input.description !== undefined ||
						input.logo !== undefined ||
						input.defaultScopes !== undefined,
					{
						message:
							"At least one provider field is required: name, description, logo, or defaultScopes",
						path: ["defaultScopes"],
					},
				),
		)
		.output(
			z.object({
				appId: z.string(),
				success: z.literal(true),
			}),
		),

	/**
	 * Delete a connection provider from the organization
	 * DELETE /connections/providers/{appId}
	 */
	deleteProvider: oc
		.route({
			method: "DELETE",
			path: "/providers/{appId}",
			summary: "Delete connection provider",
			description:
				"Remove a connection provider and all associated connections from the organization",
			successStatus: 200,
			mcp: { audience: "platform" },
		})
		.input(
			z.object({
				...StatelessDestructiveConfirmationShape,
				reason: destructiveAuditReason(
					"Audit reason for the confirmed provider deletion",
				),
				appId: z.string().min(1),
			}),
		)
		.output(
			z.object({
				success: z.literal(true),
				message: z.string(),
			}),
		),

	/**
	 * Create a connection provider scoped to a specific tedi
	 * POST /connections/tedi/{tediId}/providers
	 */
	createTediProvider: oc
		.route({
			method: "POST",
			path: "/tedi/{tediId}/providers",
			summary: "Create tedi-scoped connection provider",
			description:
				"Create a new OAuth or API key connection provider scoped to a specific tedi within the organization",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(
			z
				.object({
					tediId: z.uuid(),
				})
				.extend(ConnectionProviderConfigSchema.shape),
		)
		.output(
			z.object({
				appId: z.string(),
				name: z.string(),
			}),
		),
};
