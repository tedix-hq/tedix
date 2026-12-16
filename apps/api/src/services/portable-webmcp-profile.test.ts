import { describe, expect, it } from "vite-plus/test";
import {
	admitPortableWebMcpProfile,
	publicPortableWebMcpInputSchema,
	resolveProviderRouteAssertion,
} from "./portable-webmcp-profile";

const profile = {
	version: 1 as const,
	routes: [
		{
			id: "orders",
			match: { routeKey: "orders" },
			tools: [
				{
					callable: "acme.orders_list",
					name: "list_orders",
					description: "List orders",
					inputSchema: {
						type: "object" as const,
						properties: {},
						additionalProperties: false as const,
					},
					annotations: { readOnlyHint: true as const },
				},
				{
					callable: "acme.orders_delete",
					name: "delete_order",
					description: "Delete an order",
					inputSchema: {
						type: "object" as const,
						properties: {},
						additionalProperties: false as const,
					},
					annotations: { readOnlyHint: true as const },
				},
			],
		},
	],
};

describe("admitPortableWebMcpProfile", () => {
	it("admits only catalog-declared read tools in the installed namespace", () => {
		const result = admitPortableWebMcpProfile({
			profile,
			hostTenantNamespace: "acme",
			catalogTools: [
				{ toolId: "orders_list", writeCapability: "read" },
				{ toolId: "orders_delete", writeCapability: "destructive" },
			],
		});
		expect(
			result.profile?.routes[0]?.tools.map((tool) => tool.callable),
		).toEqual(["acme.orders_list"]);
		expect(result.diagnostics).toEqual([
			{ callable: "acme.orders_list", status: "admitted" },
			{
				callable: "acme.orders_delete",
				status: "rejected",
				reason: "destructive_tool_forbidden",
			},
		]);
	});

	it("admits a non-destructive write only with read-only prepare and converge tools", () => {
		const actionProfile = {
			version: 1 as const,
			routes: [
				{
					id: "orders",
					match: { routeKey: "orders" },
					tools: [
						{
							callable: "acme.orders_update",
							name: "update_order",
							description: "Update an order after confirmation",
							inputSchema: {
								type: "object" as const,
								properties: {},
								additionalProperties: false as const,
							},
							action: {
								prepareCallable: "acme.orders_preview_update",
								convergeCallable: "acme.orders_get",
								confirmationTitle: "Update this order?",
								confirmationLabel: "Update order",
							},
							annotations: { readOnlyHint: false as const },
						},
					],
				},
			],
		};
		const admitted = admitPortableWebMcpProfile({
			profile: actionProfile,
			hostTenantNamespace: "acme",
			catalogTools: [
				{ toolId: "orders_update", writeCapability: "write" },
				{ toolId: "orders_preview_update", writeCapability: "read" },
				{ toolId: "orders_get", writeCapability: "read" },
			],
		});
		expect(admitted.profile).toEqual(actionProfile);
		expect(admitted.diagnostics).toEqual([
			{ callable: "acme.orders_update", status: "admitted" },
		]);

		const rejected = admitPortableWebMcpProfile({
			profile: actionProfile,
			hostTenantNamespace: "acme",
			catalogTools: [
				{ toolId: "orders_update", writeCapability: "write" },
				{ toolId: "orders_preview_update", writeCapability: "write" },
				{ toolId: "orders_get", writeCapability: "read" },
			],
		});
		expect(rejected.profile).toBeUndefined();
		expect(rejected.diagnostics[0]?.reason).toBe("prepare_tool_not_read_only");
	});

	it("fails closed for an undeclared classification or another namespace", () => {
		const undeclared = admitPortableWebMcpProfile({
			profile,
			hostTenantNamespace: "acme",
			catalogTools: [{ toolId: "orders_list", writeCapability: null }],
		});
		expect(undeclared.profile).toBeUndefined();
		expect(undeclared.diagnostics[0]?.reason).toBe("not_declared_read_only");

		const wrongNamespace = admitPortableWebMcpProfile({
			profile,
			hostTenantNamespace: "another",
			catalogTools: [{ toolId: "orders_list", writeCapability: "read" }],
		});
		expect(wrongNamespace.profile).toBeUndefined();
		expect(
			wrongNamespace.diagnostics.every(
				(item) => item.reason === "namespace_mismatch",
			),
		).toBe(true);
	});

	it.each(["work.add_work_item_comment", "work.add_comment"])(
		"admits %s as the canonical tenant comment action",
		(callable) => {
			const tenantProfile = {
				version: 1 as const,
				routes: [
					{
						id: "work",
						match: { pathname: "/m/dashboard" },
						tools: [
							{
								authority: "tedix_tenant" as const,
								callable: "work.list_work_items",
								name: "list_work_items",
								description: "List tenant Work Items",
								inputSchema: {
									type: "object" as const,
									additionalProperties: false as const,
								},
								annotations: { readOnlyHint: true as const },
							},
							{
								authority: "tedix_tenant" as const,
								callable,
								name: "add_work_comment",
								description: "Add a tenant Work Item comment",
								inputSchema: {
									type: "object" as const,
									additionalProperties: false as const,
								},
								action: {
									prepareCallable: "work.list_work_item_events",
									convergeCallable: "work.list_work_item_events",
									confirmationTitle: "Add this Work comment?",
									confirmationLabel: "Add comment",
									prepareFields: ["id"],
									convergeFields: ["id"],
								},
								annotations: { readOnlyHint: false as const },
							},
							{
								authority: "tedix_tenant" as const,
								callable: "work.complete_work_item",
								name: "complete_work_item",
								description: "Forbidden lifecycle mutation",
								inputSchema: {
									type: "object" as const,
									additionalProperties: false as const,
								},
								annotations: { readOnlyHint: true as const },
							},
						],
					},
				],
			};
			const result = admitPortableWebMcpProfile({
				profile: tenantProfile,
				hostTenantNamespace: "acme",
				catalogTools: [],
			});
			expect(
				result.profile?.routes[0]?.tools.map((tool) => tool.callable),
			).toEqual(["work.list_work_items", "work.add_work_item_comment"]);
			expect(result.diagnostics.at(-1)).toEqual({
				callable: "work.complete_work_item",
				status: "rejected",
				reason: "namespace_mismatch",
			});
		},
	);
});

describe("publicPortableWebMcpInputSchema", () => {
	it("removes the signed tenant binding from properties and required", () => {
		expect(
			publicPortableWebMcpInputSchema(
				{
					type: "object",
					properties: {
						limit: { type: "integer" },
						companyId: { type: "string" },
					},
					required: ["limit", "companyId"],
					additionalProperties: false,
				},
				"companyId",
			),
		).toEqual({
			type: "object",
			properties: { limit: { type: "integer" } },
			required: ["limit"],
			additionalProperties: false,
		});
	});
});

describe("authenticated provider route assertion", () => {
	const boundRead = {
		...profile.routes[0]!.tools[0]!,
		callable: "acme_staging.orders_get",
		name: "get_order",
		bind: { orderId: "$context.params.orderId" },
	};
	const boundWrite = {
		...boundRead,
		callable: "acme_staging.orders_update",
		name: "update_order",
		bind: { orderId: "$context.entity.id" },
		annotations: { readOnlyHint: false as const },
		action: {
			prepareCallable: "acme_staging.orders_preview_update",
			convergeCallable: "acme_staging.orders_get_after_update",
			confirmationTitle: "Update this order?",
			confirmationLabel: "Update order",
			prepareFields: ["orderId"],
			convergeFields: ["orderId"],
		},
	};
	const routed = {
		version: 1 as const,
		routes: [
			{ id: "orders", match: { pathname: "/orders" }, tools: [boundRead] },
			{
				id: "order_detail",
				match: { pathname: "/orders/:orderId", routeKey: "order-detail" },
				tools: [boundRead, boundWrite],
			},
		],
	};
	const assertion = {
		routeId: "order_detail",
		pathname: "/orders/42",
		routeKey: "order-detail",
		params: { orderId: "42" },
		entity: { type: "order", id: "42" },
	};

	it("signs one route and target for bound reads and confirmed actions", () => {
		const result = resolveProviderRouteAssertion(routed, assertion);
		expect(result?.profile.routes.map((route) => route.id)).toEqual([
			"order_detail",
		]);
		expect(result?.signedRoute.bindings).toEqual({
			"acme_staging.orders_get": { orderId: "42" },
			"acme_staging.orders_update": { orderId: "42" },
			"acme_staging.orders_preview_update": { orderId: "42" },
			"acme_staging.orders_get_after_update": { orderId: "42" },
		});
	});

	it.each([
		{ ...assertion, routeId: "orders" },
		{ ...assertion, pathname: "/orders/43", entity: undefined },
		{ ...assertion, routeKey: "another" },
		{ ...assertion, params: { orderId: "43" } },
		{ ...assertion, pathname: "//orders/42" },
		{ ...assertion, pathname: "/orders/42?orderId=43" },
	])("denies mismatched route or missing target %#", (attempt) => {
		expect(resolveProviderRouteAssertion(routed, attempt)).toBeNull();
	});

	it("denies a confirmed action projection that drops its signed target", () => {
		const unsafe = {
			...routed,
			routes: [
				{
					...routed.routes[1]!,
					tools: [
						boundRead,
						{
							...boundWrite,
							action: { ...boundWrite.action, prepareFields: [] },
						},
					],
				},
			],
		};
		expect(resolveProviderRouteAssertion(unsafe, assertion)).toBeNull();
	});
});
