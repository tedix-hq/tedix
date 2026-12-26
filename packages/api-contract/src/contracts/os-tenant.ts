import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { SURFACE_SLUG_PATTERN } from "@tedix/tenant-directory";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	PersonalAgentConversationRequestSchema,
	PersonalAgentConversationResultSchema,
} from "../schemas/personal-agent-conversation";
import {
	PersonalAgentOperationRequestSchema,
	PersonalAgentOperationResultSchema,
	PersonalAgentOperationSettlementResultSchema,
	PersonalAgentOperationSettlementSchema,
} from "../schemas/personal-agent-operation";
import { PersonalAgentDiscoverySchema } from "../schemas/organization-discovery";
import {
	PersonalAgentSessionRequestSchema,
	PersonalAgentSessionResultSchema,
	PersonalAgentInterfacesRequestSchema,
	PersonalAgentInterfacesResultSchema,
	PersonalAgentResourceSchema,
} from "../schemas/personal-agent-session";

/**
 * Internal OS tenant resolution for the `tedix-os` edge Worker.
 *
 * The `*.os.tedix.dev` wildcard DNS record makes every slug resolve, so the
 * origin router must re-establish the fail-closed property per request: only a
 * provisioned organization (`features.os`) may be served the shell.
 *
 * Deliberately slug-keyed — the hostname slug is the only identity the edge
 * has before any session exists. Registered in `contract-routers.ts` ROUTERS
 * for contract/router parity, but every route carries `mcp.hidden` so
 * projection can never surface it on an MCP app.
 * Service-binding auth only; this is routing context, never authorization:
 * `apps/api` re-derives the caller's organization on every data request
 * regardless of what hostname served the shell.
 */
export const osTenantContract = oc
	.route({ tags: ["os-tenant"], prefix: "/os-tenant" })
	.errors(baseErrors)
	.router({
		personalAgentConversation: oc
			.route({ method: "POST", mcp: { audience: "service", hidden: true } })
			.input(PersonalAgentConversationRequestSchema)
			.output(PersonalAgentConversationResultSchema),
		personalAgentInterfaces: oc
			.route({ method: "POST", mcp: { audience: "service", hidden: true } })
			.input(PersonalAgentInterfacesRequestSchema)
			.output(PersonalAgentInterfacesResultSchema),
		personalAgentOperation: oc
			.route({ method: "POST", mcp: { audience: "service", hidden: true } })
			.input(PersonalAgentOperationRequestSchema)
			.output(PersonalAgentOperationResultSchema),
		personalAgentOperationSettle: oc
			.route({ method: "POST", mcp: { audience: "service", hidden: true } })
			.input(PersonalAgentOperationSettlementSchema)
			.output(PersonalAgentOperationSettlementResultSchema),
		personalAgentSession: oc
			.route({ method: "POST", mcp: { audience: "service", hidden: true } })
			.input(PersonalAgentSessionRequestSchema)
			.output(PersonalAgentSessionResultSchema),
		personalAgentResource: oc
			.route({ method: "GET", mcp: { audience: "service", hidden: true } })
			.input(
				z.object({
					organizationId: z.string().min(1),
					appId: z.string().min(1),
					hostname: z.string().min(1).max(253),
				}),
			)
			.output(PersonalAgentResourceSchema.nullable()),
		resolveHostname: oc
			.route({ method: "GET", mcp: { audience: "service", hidden: true } })
			.input(z.object({ hostname: z.string().min(1).max(253) }))
			.output(
				z.object({
					provisioned: z.boolean(),
					slug: z.string().nullable(),
					organizationId: z.string().nullable(),
					descopeTenantId: z.string().nullable(),
					identityProvider: z.literal("oidc").optional(),
				}),
			),
		personalAgentDiscovery: oc
			.route({ method: "GET", mcp: { audience: "service", hidden: true } })
			.input(
				z.object({
					organizationId: z.string().min(1),
					hostname: z.string().min(1).max(253),
				}),
			)
			.output(PersonalAgentDiscoverySchema.nullable()),
		resolve: oc
			.route({
				method: "POST",
				path: "/resolve",
				summary: "Resolve whether a hostname slug is a provisioned OS tenant",
				mcp: { audience: "service", hidden: true },
			})
			.input(
				z.object({
					slug: z
						.string()
						.min(1)
						.max(63)
						.regex(SURFACE_SLUG_PATTERN)
						.describe("The `{slug}.os.tedix.dev` hostname label"),
				}),
			)
			.output(
				z.object({
					provisioned: z.boolean(),
					identityProvider: z.literal("oidc").optional(),
					organizationId: z
						.string()
						.nullable()
						.describe(
							"The provisioned organization id; null when unprovisioned",
						),
					descopeTenantId: z
						.string()
						.nullable()
						.describe(
							"The org's Descope tenant id, for the edge worker to assert as the host-bound tenant on proxied requests (apps/api still proves the caller's membership); null when unprovisioned or unset",
						),
				}),
			),
	});
