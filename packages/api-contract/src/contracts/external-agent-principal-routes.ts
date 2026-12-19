import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { ExternalAgentScopesSchema } from "./external-agent-credential-schemas";
import {
	ExternalAgentGovernedCredentialBindingTypeSchema,
	ExternalAgentM2mCredentialSchema,
	ExternalAgentPrincipalMetadataSchema,
	ExternalAgentPrincipalSchema,
	ExternalAgentPrincipalStatusSchema,
	ExternalAgentPrincipalSummarySchema,
	ExternalAgentWorkManagementGrantSchema,
} from "../schemas/external-agent-identity";

const OrganizationIdSchema = z.uuid().optional();

/** Principal lifecycle: create, status, rename, Work management and listings. */
export function createExternalAgentPrincipalProcedures() {
	return {
		createPrincipal: oc
			.route({
				mcp: { tool: "create_external_agent_principal", kind: "write" },
				method: "POST",
				path: "/principals",
				summary: "Create a stable credential-bound external-agent principal",
				description:
					"An `aih_m2m` binding needs no credentialBindingId: the server mints a Descope AIH M2M client for the principal on `mcpServerUrl`, limited to `scopes`, and returns its secret once in `credential`. That client only authorizes the session exchange; it has no tool or API authority of its own.",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						key: z.string().min(1).max(120),
						displayName: z.string().min(1).max(200),
						credentialBindingType:
							ExternalAgentGovernedCredentialBindingTypeSchema,
						credentialBindingId: z.string().min(1).max(200).optional(),
						mcpServerUrl: z.url().optional(),
						scopes: ExternalAgentScopesSchema.optional(),
						metadata: ExternalAgentPrincipalMetadataSchema.optional(),
					})
					.superRefine((input, ctx) => {
						if (input.credentialBindingType === "aih_m2m") {
							if (!input.mcpServerUrl || !input.scopes)
								ctx.addIssue({
									code: "custom",
									path: ["mcpServerUrl"],
									message:
										"An aih_m2m binding requires mcpServerUrl and scopes",
								});
						} else if (!input.credentialBindingId) {
							ctx.addIssue({
								code: "custom",
								path: ["credentialBindingId"],
								message: "credentialBindingId is required for this binding",
							});
						}
					}),
			)
			.output(
				ExternalAgentPrincipalSchema.extend({
					credential: ExternalAgentM2mCredentialSchema.optional(),
				}),
			),

		setPrincipalStatus: oc
			.route({
				method: "PATCH",
				path: "/principals/{principalId}/status",
				summary: "Suspend, retire, or reactivate an external-agent principal",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					status: ExternalAgentPrincipalStatusSchema,
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		listVerificationFixtures: oc
			.route({
				mcp: {
					tool: "list_external_agent_verification_fixtures",
					kind: "read",
				},
				method: "GET",
				path: "/verification-fixtures",
				summary: "List the disposable agents a verified agent may suspend",
				description:
					"Principals an owner or admin created with `metadata.verificationFixture: true`. A verified agent session uses them to check the Connected agents status controls without touching real agents.",
			})
			.input(z.object({ organizationId: OrganizationIdSchema }).strict())
			.output(z.array(ExternalAgentPrincipalSchema)),

		setVerificationFixtureStatus: oc
			.route({
				mcp: {
					tool: "set_external_agent_verification_fixture_status",
					kind: "write",
				},
				method: "PATCH",
				path: "/verification-fixtures/{principalId}/status",
				summary: "Suspend or reactivate a disposable verification agent",
				description:
					"Only a verified agent session may call this, only for a verification fixture other than itself, and only between active and suspended. Each change writes an audit event.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					status: z.enum(["active", "suspended"]),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		disablePrincipal: oc
			.route({
				method: "POST",
				path: "/principals/{principalId}/disable",
				summary: "Disable an external-agent principal and its credentials",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					reason: z.string().trim().min(1).max(1000),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		setWorkManagement: oc
			.route({
				mcp: { tool: "set_external_agent_work_management", kind: "write" },
				method: "PATCH",
				path: "/principals/{principalId}/work-management",
				summary: "Grant or revoke an agent's Work management rights",
				description:
					"Requires a current organization owner or admin. Pass grant: null to revoke. Grants never authorize payments, sign-ins, outgoing messages or deletes.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					grant: ExternalAgentWorkManagementGrantSchema.nullable(),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		renamePrincipal: oc
			.route({
				mcp: { tool: "rename_external_agent_principal", kind: "write" },
				method: "PATCH",
				path: "/principals/{principalId}/display-name",
				summary: "Rename an external-agent principal",
				description:
					"Changes only the display name. The key stays fixed because commit provenance and stored sessions refer to it.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					displayName: z.string().trim().min(1).max(200),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		listPrincipals: oc
			.route({
				method: "GET",
				path: "/principals",
				summary: "List external-agent principals",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					limit: z.number().int().min(1).max(500).default(100),
				}),
			)
			.output(z.array(ExternalAgentPrincipalSummarySchema)),

		listPrincipalStatusPage: oc
			.route({
				method: "GET",
				path: "/principals/status-page",
				summary: "Page through external-agent principal statuses",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					afterKey: ExternalAgentPrincipalSchema.shape.key.optional(),
					limit: z.number().int().min(1).max(100).default(100),
				}),
			)
			.output(
				z.object({
					items: z.array(
						ExternalAgentPrincipalSchema.pick({
							id: true,
							key: true,
							displayName: true,
							status: true,
						}),
					),
					nextAfterKey: ExternalAgentPrincipalSchema.shape.key.nullable(),
				}),
			),
	};
}
