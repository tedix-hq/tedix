import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { SURFACE_SLUG_PATTERN } from "@tedix/tenant-directory";
import * as z from "zod";
import { SlugParamSchema } from "../schemas/common";
import {
	MemberRoleSchema,
	MemberSchema,
	OrganizationSchema,
} from "../schemas/organization";

export const organizationOnboardingProcedures = {
	/**
	 * Resolve the public MCP gateway used by first-run CLI login.
	 * GET /organizations/cli-workspace/{slug}
	 *
	 * This intentionally returns no organization id, Descope tenant id, member
	 * data, or credentials. The gateway hostname is already a public OAuth/MCP
	 * resource; this endpoint only maps the human-facing organization slug to it.
	 */
	resolveCliWorkspace: oc
		.route({
			tags: ["REST"],
			method: "GET",
			path: "/cli-workspace/{slug}",
			summary: "Resolve an organization CLI workspace",
			description:
				"Resolve an organization slug to its public unified MCP gateway for first-run CLI OAuth login.",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(SlugParamSchema)
		.output(
			z.object({
				slug: z.string(),
				name: z.string(),
				gatewayUrl: z.url(),
			}),
		),

	/**
	 * Get my organization (creates if missing)
	 * GET /organizations/my
	 *
	 * User-authenticated endpoint that ensures the user has an organization.
	 * If the organization doesn't exist, it creates one based on JWT claims.
	 * Used by authenticated launcher bootstrap for org sync.
	 */
	getMyOrganization: oc
		.route({
			method: "GET",
			path: "/my",

			summary: "Get my organization",
			description:
				"Internal bootstrap RPC. Get the current user's organization from JWT context and create organization/member state when missing.",
			mcp: { audience: "platform" },
		})
		.input(z.object({}))
		.output(
			z.object({
				organization: OrganizationSchema,
				member: MemberSchema,
				created: z.object({
					organization: z.boolean(),
					member: z.boolean(),
				}),
			}),
		),

	/**
	 * Enable Tedix OS for any organization the signed-in person owns.
	 *
	 * This is deliberately separate from the ordinary organization settings
	 * mutation: the apex launcher has account-level identity but no selected
	 * tenant yet. The handler proves active D1 ownership directly, then makes
	 * the existing organization launchable by enabling features.os.
	 */
	completeOsOnboarding: oc
		.route({
			method: "POST",
			path: "/os-onboarding",

			summary: "Complete Tedix OS onboarding",
			description:
				"Enable Tedix OS for an existing organization where the signed-in person is an active owner, even while using another OS organization. Supply the existing name and slug to preserve them. Idempotent; requires app-write scope and owner membership, not platform administration.",
			mcp: {
				hidden: true,
				retired: true,
				endpointScope: true,
				scope: "mcp:apps.write",
			},
		})
		.input(
			z.object({
				organizationId: z
					.uuid()
					.describe("Existing organization owned by the signed-in user."),
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe("Human-readable organization name."),
				slug: z
					.string()
					.trim()
					.min(1)
					.max(63)
					.regex(SURFACE_SLUG_PATTERN)
					.describe(
						"Canonical hostname label for https://{slug}.os.tedix.dev.",
					),
			}),
		)
		.output(OrganizationSchema),

	/**
	 * Sync organization and member from Descope
	 * POST /organizations/sync-from-descope
	 *
	 * Internal endpoint used during auth callback to ensure
	 * organization and member records exist in D1 after Descope login
	 */
	syncFromDescope: oc
		.route({
			method: "POST",
			path: "/sync-from-descope",
			summary: "Sync from Descope",
			description:
				"Sync organization and member from Descope IDs (internal auth flow)",
			mcp: { hidden: true, retired: true },
		})
		.input(
			z.object({
				descopeTenantId: z.string(),
				descopeUserId: z.string(),
				email: z.email(),
				name: z.string().optional(),
				role: MemberRoleSchema.optional().default("member"),
			}),
		)
		.output(
			z.object({
				organization: OrganizationSchema,
				member: MemberSchema,
			}),
		),
};
