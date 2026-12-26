import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	CreatePersonalResourceDelegationSchema,
	ListedPersonalResourceDelegationSchema,
	PersonalResourceDelegationSchema,
} from "../schemas/personal-resource-delegations";
export const personalResourceDelegationsContract = oc
	.route({
		tags: ["personal-resource-delegations"],
		prefix: "/personal-resource-delegations",
	})
	.errors(baseErrors)
	.router({
		create: oc
			.route({
				description:
					"Grant a specific worker access to declared tools for a personal resource.",
				method: "POST",
				mcp: {
					tool: "create_personal_resource_delegation",
					kind: "destructive",
					scope: "mcp:settings.admin",
				},
			})
			.input(CreatePersonalResourceDelegationSchema)
			.output(PersonalResourceDelegationSchema),
		list: oc
			.route({
				description:
					"List personal resource delegations visible to the caller.",
				mcp: {
					tool: "list_personal_resource_delegations",
					kind: "read",
					scope: "mcp:settings.read",
				},
			})
			.input(
				z
					.object({ limit: z.number().int().min(1).max(100).optional() })
					.strict(),
			)
			.output(z.array(ListedPersonalResourceDelegationSchema)),
		revoke: oc
			.route({
				description: "Revoke a personal resource delegation by ID.",
				method: "POST",
				mcp: {
					tool: "revoke_personal_resource_delegation",
					kind: "destructive",
					scope: "mcp:settings.admin",
				},
			})
			.input(z.object({ id: z.uuid() }).strict())
			.output(PersonalResourceDelegationSchema),
	});
