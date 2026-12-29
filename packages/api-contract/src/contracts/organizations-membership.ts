import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	createPaginatedResponseSchema,
	PaginationSchema,
	QueryBooleanSchema,
} from "../schemas/common";
import { MemberSchema, OrganizationTypeSchema } from "../schemas/organization";

export const organizationMembershipProcedures = {
	leaveMembership: oc
		.route({
			method: "POST",
			summary: "Preview or confirm leaving an organization",
			mcp: { hidden: true, retired: true },
		})
		.input(
			z.object({ organizationId: z.string().min(1), confirmed: z.boolean() }),
		)
		.output(
			z.object({
				status: z.enum([
					"ready",
					"last_owner",
					"personal",
					"left",
					"provider_pending",
				]),
			}),
		),

	/**
	 * List all organizations for the current user
	 * GET /organizations/mine
	 */
	listMine: oc
		.route({
			tags: ["REST"],
			method: "GET",
			path: "/mine",
			summary: "List my organizations",
			description: "List all organizations the current user is a member of",
			mcp: { audience: "platform" },
		})
		.input(
			PaginationSchema.extend({
				activeOnly: QueryBooleanSchema.optional().default(true),
			}),
		)
		.output(
			createPaginatedResponseSchema(
				z.object({
					member: MemberSchema,
					organizationId: z.string(),
					organizationName: z.string(),
					organizationSlug: z.string(),
					organizationLogoUrl: z.string().nullable(),
					organizationType: OrganizationTypeSchema,
					descopeTenantId: z.string().nullable(),
					appsCount: z.number().nullable(),
					tediCount: z.number(),
				}),
			),
		),

	/**
	 * List ALL organizations the user is a D1 member of, with each org's
	 * resolved unified MCP gateway URL.
	 * GET /organizations/mine/all
	 *
	 * Unlike listMine (scoped to the JWT's current `tenants` claim), this uses
	 * D1 membership as the authority, so a tenant-scoped token (e.g. a
	 * per-gateway CLI login) can still enumerate every org the user belongs to.
	 * Read-only enumeration of the caller's OWN memberships.
	 */
	listAllMine: oc
		.route({
			tags: ["REST"],
			method: "GET",
			path: "/mine/all",
			summary: "List all my organizations (D1 membership authority)",
			description:
				"List your D1 memberships and their MCP gateway URLs, regardless of the token's tenant.",
		})
		.input(
			PaginationSchema.extend({
				activeOnly: QueryBooleanSchema.optional().default(true),
			}),
		)
		.output(
			createPaginatedResponseSchema(
				z.object({
					member: MemberSchema,
					organizationId: z.string(),
					organizationName: z.string(),
					organizationSlug: z.string(),
					organizationLogoUrl: z.string().nullable(),
					organizationType: OrganizationTypeSchema,
					descopeTenantId: z.string().nullable(),
					appsCount: z.number().nullable(),
					tediCount: z.number(),
					mcpGatewaySlug: z.string().nullable(),
					mcpGatewayUrl: z.string().nullable(),
				}),
			),
		),

	/**
	 * List the caller's active, provisioned OS organizations.
	 * RPC-only launcher projection: unlike listAllMine it excludes organizations
	 * without features.os and returns no gateway or operational metadata.
	 */
	listOsMine: oc
		.route({
			summary: "List my provisioned Tedix OS organizations",
			description:
				"List active D1 memberships whose organizations explicitly enable the Tedix OS, for the tenant-neutral os.tedix.dev launcher.",
			mcp: { hidden: true, retired: true, audience: "platform" },
		})
		.input(PaginationSchema)
		.output(
			createPaginatedResponseSchema(
				z.object({
					organizationId: z.string(),
					organizationName: z.string(),
					organizationSlug: z.string(),
					organizationLogoUrl: z
						.string()
						.nullable()
						.describe(
							"Optional organization branding; null when no launcher logo has been configured.",
						),
				}),
			),
		),
};
