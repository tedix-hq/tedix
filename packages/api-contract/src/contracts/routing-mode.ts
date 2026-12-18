import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	GetRoutingModeInputSchema,
	GetRoutingModeResultSchema,
	ResolveRoutingModeInputSchema,
	ResolvedRoutingModeSchema,
	SetRoutingModeInputSchema,
	RoutingHistoryInputSchema,
	RoutingHistoryResultSchema,
} from "../schemas/routing-mode";

import {
	RoutingProfileStateSchema,
	RoutingProfileTargetSchema,
	SetRoutingProfileInputSchema,
} from "../schemas/routing-profile";

/**
 * Routing mode: how Clef and the nightly retune trade quality against cost
 * for the organization, a project or one Work Item.
 */
export const routingModeContract = oc
	.route({ tags: ["routing-mode"], prefix: "/routing-mode" })
	.errors(baseErrors)
	.router({
		get: oc
			.route({
				method: "GET",
				path: "/state",
				summary: "Read the routing mode, pins, recent picks and outcomes",
				description:
					"Returns the organization's routing mode (Adaptive, Quality or Economy), every project and Work Item pin, Clef's 20 most recent tool picks with their mode and reason, and 7- and 30-day success rate and cost per success with the trend.",
				mcp: { scope: "mcp:apps.read" },
			})
			.input(GetRoutingModeInputSchema)
			.output(GetRoutingModeResultSchema),
		history: oc
			.route({
				method: "POST",
				path: "/history",
				summary: "List routing decisions for the organization or a Work Item",
				description:
					"Returns newest decisions first. Use nextCursor to page. Organization history groups identical decisions within one Work revision by default. Work Item history returns every decision by default. Filters apply before grouping; until is exclusive. Set explain to add each decision's diagnostic: the runner policy revision in effect, each offered route's menu position, policy position and score rank, whether calibration changed the ranking, and whether its balance or allowance reading was fresh or unknown.",
				mcp: {
					tool: "list_routing_history",
					renameFrom: "history_routing_mode",
					kind: "read",
					scope: "mcp:apps.read",
				},
			})
			.input(RoutingHistoryInputSchema)
			.output(RoutingHistoryResultSchema),
		resolve: oc
			.route({
				method: "POST",
				path: "/resolve",
				summary: "Resolve the routing mode for a Work Item or project",
				description:
					"Returns the mode that applies: the Work Item's pin, then its project's, then the organization's, then Adaptive. The nightly retune and other routers read this before choosing.",
				mcp: { kind: "read", scope: "mcp:apps.read" },
			})
			.input(ResolveRoutingModeInputSchema)
			.output(ResolvedRoutingModeSchema),
		getProfile: oc
			.route({
				method: "GET",
				path: "/profile",
				summary:
					"Read a routing profile: the default route and route preferences",
				description:
					'Pass {} or { scope: "organization" } for the organization\'s profile, or { scope: "project" | "owner", scopeId } for a project or an owner. Returns the inherited and effective profile, the stored patch and whether you can edit it.',
				mcp: {
					tool: "get_routing_profile",
					renameFrom: "get_profile",
					scope: "mcp:apps.read",
				},
			})
			.input(RoutingProfileTargetSchema)
			.output(RoutingProfileStateSchema),
		setProfile: oc
			.route({
				method: "POST",
				path: "/profile",
				summary:
					"Set the default route and route preferences for an organization, project or owner",
				mcp: {
					tool: "set_routing_profile",
					renameFrom: "set_profile",
					scope: "mcp:apps.write",
				},
			})
			.input(SetRoutingProfileInputSchema)
			.output(RoutingProfileStateSchema),
		set: oc
			.route({
				method: "POST",
				path: "/set",
				summary: "Set the routing mode or pin one",
				description:
					"Organization owners only. Sets the organization's mode (and its Economy success floor), or pins a mode on a project or Work Item; `mode: null` removes a pin.",
				mcp: { scope: "mcp:apps.write" },
			})
			.input(SetRoutingModeInputSchema)
			.output(GetRoutingModeResultSchema),
	});
