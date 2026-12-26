import { ProviderOnboardingSchema } from "../schemas/provider-onboarding";
import {
	EmbeddedWidgetAccessPolicySchema,
	EmbeddedWidgetAccessConfigurationSchema,
	EmbeddedWidgetAccessDecisionSchema,
} from "../schemas/embedded-widget-access";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { JsonValueSchema } from "../schemas/common";
import { PortableWebMcpProfileSchema } from "../schemas/portable-webmcp";

export const ProviderInstallationSchema = z.object({
	id: z.uuid(),
	providerOrganizationId: z.uuid(),
	providerAppId: z.uuid(),
	providerApiKeyId: z.uuid(),
	externalTenantId: z.string().trim().min(1).max(200),
	customerOrganizationId: z.uuid(),
	primaryWorkspaceId: z.uuid(),
	primaryTediId: z.uuid(),
	allowedOrigin: z.url(),
	hostTenantArgument: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
	hostTenantNamespace: z.string().regex(/^[a-z][a-z0-9_]{1,127}$/),
	status: z.enum(["active", "paused"]),
	provisionedBy: z.string().min(1),
	provenance: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.describe(
			"Optional operator-supplied audit metadata; null when the installation was provisioned without external provenance.",
		),
	createdAt: z.string(),
	updatedAt: z.string(),
	pausedAt: z
		.string()
		.nullable()
		.describe("Null while the provider installation is active."),
});

export function createTedisWidgetAccessProcedures() {
	return {
		listWidgetAccessConfigurations: oc
			.route({
				method: "GET",
				path: "/embedded-installations/access",
				summary: "List provider widget access settings",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(z.object({}).strict())
			.output(
				z.object({ data: z.array(EmbeddedWidgetAccessConfigurationSchema) }),
			),
		updateWidgetAccessConfiguration: oc
			.route({
				method: "POST",
				path: "/embedded-installations/{installationId}/access",
				summary: "Update provider widget access settings",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					expectedRevision: z.number().int().nonnegative(),
					policy: EmbeddedWidgetAccessPolicySchema,
				}),
			)
			.output(EmbeddedWidgetAccessConfigurationSchema),
		previewWidgetAccess: oc
			.route({
				method: "POST",
				path: "/embedded-installations/{installationId}/access/preview",
				summary: "Test saved widget access for a user",
				mcp: { scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					hostUserId: z.string().trim().min(1).max(200),
				}),
			)
			.output(EmbeddedWidgetAccessDecisionSchema),
		authorizeEmbeddedWidgetAccess: oc
			.route({
				method: "POST",
				path: "/embedded-installations/access/authorize",
				summary: "Check current embedded widget authority",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					providerAppId: z.uuid(),
					externalTenantId: z.string(),
					allowedOrigin: z.string().url(),
					hostUserId: z.string().min(1).max(200),
				}),
			)
			.output(EmbeddedWidgetAccessDecisionSchema),

		validatePortableWebMcpProfile: oc
			.route({
				method: "POST",
				path: "/embedded-installations/{installationId}/webmcp/validate",
				summary: "Validate a Portable WebMCP profile",
				description:
					"Validates provider-managed route tools against the provider-owned installation namespace and the installed app's authoritative read-only tool classifications. It grants no execution authority.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					profile: PortableWebMcpProfileSchema,
				}),
			)
			.output(
				z.object({
					valid: z.boolean(),
					admittedCallables: z.array(z.string()).max(1_000),
					diagnostics: z
						.array(
							z.object({
								callable: z.string(),
								status: z.enum(["admitted", "rejected"]),
								reason: z
									.enum([
										"namespace_mismatch",
										"tool_unavailable",
										"not_declared_read_only",
										"write_confirmation_required",
										"prepare_tool_not_read_only",
										"converge_tool_not_read_only",
										"destructive_tool_forbidden",
									])
									.optional()
									.describe(
										"Absent only when the callable was admitted; rejected callables carry the fail-closed reason.",
									),
							}),
						)
						.max(1_000),
				}),
			),

		listPortableWebMcpConfigurations: oc
			.route({
				method: "GET",
				path: "/embedded-installations/webmcp",
				summary: "List Portable WebMCP configurations",
				description:
					"Lists provider-owned installations with their published profile revision and eligible read-only catalog tools.",
				mcp: { scope: "mcp:tedis.read" },
			})
			.output(
				z.array(
					z.object({
						installationId: z.uuid(),
						providerAppId: z.uuid(),
						externalTenantId: z.string(),
						hostTenantNamespace: z.string(),
						revision: z.number().int().nonnegative(),
						profile: PortableWebMcpProfileSchema.nullable().describe(
							"Null until this installation publishes its first tenant-scoped profile revision.",
						),
						history: z.array(
							z.object({
								revision: z.number().int().positive(),
								profile: PortableWebMcpProfileSchema,
								changeSummary: z.string(),
								publishedAt: z.string(),
								publishedBy: z.string(),
							}),
						),
						activation: z.object({
							status: z.enum(["ready", "unconfigured", "blocked"]),
							routeCount: z.number().int().nonnegative(),
							admittedToolCount: z.number().int().nonnegative(),
							rejectedToolCount: z.number().int().nonnegative(),
							reasonCodes: z
								.array(
									z.enum([
										"profile_missing",
										"namespace_mismatch",
										"tool_unavailable",
										"not_declared_read_only",
										"write_confirmation_required",
										"prepare_tool_not_read_only",
										"converge_tool_not_read_only",
										"destructive_tool_forbidden",
									]),
								)
								.describe(
									"Content-free, tenant-safe activation diagnostics for provider operators.",
								),
						}),
						eligibleTools: z.array(
							z.object({
								toolId: z.string(),
								callable: z.string(),
								title: z
									.string()
									.nullable()
									.describe(
										"Null when the catalog tool has no optional display title.",
									),
								description: z
									.string()
									.nullable()
									.describe(
										"Null when the catalog tool has no optional agent-facing description.",
									),
								inputSchema: z.record(z.string(), z.unknown()),
								writeCapability: z.enum(["read", "write"]),
							}),
						),
					}),
				),
			),

		publishPortableWebMcpProfile: oc
			.route({
				method: "POST",
				path: "/embedded-installations/{installationId}/webmcp/publish",
				summary: "Publish a Portable WebMCP profile revision",
				description:
					"Validates and compare-and-swap publishes one provider installation profile. Every publication creates an immutable bounded revision.",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.write" },
			})
			.input(
				z.object({
					installationId: z.uuid(),
					expectedRevision: z.number().int().nonnegative(),
					profile: PortableWebMcpProfileSchema,
					changeSummary: z.string().trim().min(1).max(500),
				}),
			)
			.output(
				z.object({
					installationId: z.uuid(),
					revision: z.number().int().positive(),
					profile: PortableWebMcpProfileSchema,
				}),
			),

		configureProviderOnboarding: oc
			.route({
				method: "PUT",
				path: "/embedded-installations/onboarding/{providerOrganizationId}",
				summary: "Configure provider customer onboarding defaults",
				description:
					"Platform administration configures the provider-owned integration and explicit sponsored billing defaults. Does not change existing customer installations.",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					providerOrganizationId: z.uuid(),
					config: ProviderOnboardingSchema,
				}),
			)
			.output(z.object({ configured: z.boolean() })),

		getProviderOnboardingStatus: oc
			.route({
				method: "GET",
				path: "/embedded-installations/onboarding",
				summary: "Check whether customer activation is configured",
				mcp: { hidden: true, retired: true, scope: "mcp:tedis.read" },
			})
			.input(z.object({}))
			.output(z.object({ configured: z.boolean() })),

		activateProviderCustomer: oc
			.route({
				method: "POST",
				path: "/embedded-installations/activate",
				summary: "Activate an embedded assistant for a business",
				description:
					"Provider console administrators supply only their business ID and name. Protected provider defaults determine identity, billing and integration settings. Existing installations are preserved.",
				mcp: { scope: "mcp:tedis.write" },
			})
			.input(
				z.strictObject({
					externalTenantId: z.string().trim().min(1).max(200),
					name: z.string().trim().min(1).max(100),
				}),
			)
			.output(z.object({ installationId: z.uuid() })),

		provisionProviderInstallation: oc
			.route({
				method: "PUT",
				path: "/embedded-installations",
				summary: "Provision a provider-to-customer Tedi installation",
				description:
					"Link existing customer resources or automatically create an isolated organization, workspace and worker with explicit internal billing and sponsorship. Automatic retries return existing installations unchanged. Requires platform administration.",
				mcp: { audience: "platform" },
			})
			.input(
				z
					.object({
						providerOrganizationId: z.uuid(),
						providerAppId: z.uuid(),
						providerApiKeyId: z.uuid(),
						externalTenantId: z.string().trim().min(1).max(200),
						customerOrganizationId: z
							.uuid()
							.optional()
							.describe(
								"Omitted only when customer configuration creates the organization.",
							),
						primaryWorkspaceId: z
							.uuid()
							.optional()
							.describe(
								"Omitted only when customer configuration creates the workspace.",
							),
						primaryTediId: z
							.uuid()
							.optional()
							.describe(
								"Omitted only when customer configuration creates the worker.",
							),
						customer: z
							.object({
								name: z.string().trim().min(1).max(100),
								billingPlanKey: z.enum(["growth", "business", "enterprise"]),
								ownerUserId: z
									.string()
									.min(1)
									.optional()
									.describe(
										"Required for machine callers; human callers use their authenticated identity.",
									),
								ownerEmail: z
									.email()
									.optional()
									.describe(
										"Required for machine callers; human callers use their authenticated email.",
									),
								language: z
									.string()
									.min(2)
									.max(10)
									.optional()
									.describe(
										"Omit to use the standard worker language behavior.",
									),
								timezone: z
									.string()
									.max(100)
									.optional()
									.describe(
										"Omit to use the standard worker timezone behavior.",
									),
								personality: z
									.string()
									.max(10000)
									.optional()
									.describe("Omit to use the standard worker instructions."),
							})
							.optional()
							.describe(
								"Create isolated customer resources automatically. Existing installations are returned unchanged; no customer OS onboarding is performed.",
							),
						allowedOrigin: z
							.url()
							.refine(
								(value) =>
									URL.canParse(value) && new URL(value).origin === value,
								{
									message: "allowedOrigin must be an origin without a path",
								},
							),
						hostTenantArgument: z
							.string()
							.regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
						hostTenantNamespace: z.string().regex(/^[a-z][a-z0-9_]{1,127}$/),
						provenance: z
							.record(z.string(), JsonValueSchema)
							.optional()
							.describe(
								"Optional audit metadata describing the provisioning source or rollout.",
							),
					})
					.refine(
						(value) =>
							value.customer
								? !value.customerOrganizationId &&
									!value.primaryWorkspaceId &&
									!value.primaryTediId
								: !!value.customerOrganizationId &&
									!!value.primaryWorkspaceId &&
									!!value.primaryTediId,
						{
							message:
								"Provide either customer configuration or all three existing resource IDs",
						},
					),
			)
			.output(ProviderInstallationSchema),

		getProviderInstallation: oc
			.route({
				method: "GET",
				path: "/embedded-installations/{providerOrganizationId}/{providerAppId}/{externalTenantId}",
				summary: "Get a provider Tedi installation",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					providerOrganizationId: z.uuid(),
					providerAppId: z.uuid(),
					externalTenantId: z.string().trim().min(1).max(200),
				}),
			)
			.output(ProviderInstallationSchema),

		setProviderInstallationPaused: oc
			.route({
				method: "POST",
				path: "/embedded-installations/{providerOrganizationId}/{installationId}/pause",
				summary: "Pause or resume a provider Tedi installation",
				mcp: { hidden: true, retired: true, audience: "platform" },
			})
			.input(
				z.object({
					providerOrganizationId: z.uuid(),
					installationId: z.uuid(),
					paused: z.boolean(),
				}),
			)
			.output(ProviderInstallationSchema),
	};
}
