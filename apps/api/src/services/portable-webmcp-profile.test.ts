import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { describe, expect, it } from "vite-plus/test";
import {
	admitPortableWebMcpProfile,
	publicPortableWebMcpInputSchema,
	resolveProviderRouteAssertion,
	type PortableWebMcpCatalogTool,
} from "./portable-webmcp-profile";

const listOrders = {
	callable: "acme.orders_list",
	name: "list_orders",
	description: "List orders",
	inputSchema: { type: "object", additionalProperties: false } as const,
	annotations: { readOnlyHint: true } as const,
};

const updateOrder = {
	...listOrders,
	callable: "acme.orders_update",
	name: "update_order",
	description: "Update an order after confirmation",
	annotations: { readOnlyHint: false } as const,
	action: {
		prepareCallable: "acme.orders_preview_update",
		convergeCallable: "acme.orders_get",
		confirmationTitle: "Update this order?",
		confirmationLabel: "Update order",
	},
};

type Route = PortableWebMcpProfile["routes"][number];

function admitTools(
	tools: Route["tools"],
	catalogTools: readonly PortableWebMcpCatalogTool[],
) {
	return admitPortableWebMcpProfile({
		profile: {
			version: 1,
			routes: [{ id: "orders", match: { pathname: "/orders" }, tools }],
		},
		hostTenantNamespace: "acme",
		catalogTools,
	}).profile?.routes[0]?.tools.map((tool) => tool.callable);
}

describe("admitPortableWebMcpProfile", () => {
	it("admits declared reads only from the installed namespace", () => {
		expect(
			admitTools(
				[
					listOrders,
					{
						...listOrders,
						callable: "other.orders_list",
						name: "list_other_orders",
					},
					{
						...listOrders,
						callable: "acme.orders_export",
						name: "export_orders",
						description: "Export orders",
					},
					{
						...listOrders,
						callable: "acme.orders_delete",
						name: "delete_order",
						description: "Delete an order",
					},
				],
				[
					{ toolId: "orders_list", writeCapability: "read" },
					{ toolId: "orders_export", writeCapability: null },
					{ toolId: "orders_delete", writeCapability: "destructive" },
				],
			),
		).toEqual(["acme.orders_list"]);
	});

	it.each([
		{
			decision: "admits",
			prepareCapability: "read",
			expected: ["acme.orders_update"],
		},
		{ decision: "rejects", prepareCapability: "write", expected: undefined },
	] as const)(
		"$decision a confirmed write with a $prepareCapability prepare tool",
		({ prepareCapability, expected }) => {
			expect(
				admitTools(
					[updateOrder],
					[
						{ toolId: "orders_update", writeCapability: "write" },
						{
							toolId: "orders_preview_update",
							writeCapability: prepareCapability,
						},
						{ toolId: "orders_get", writeCapability: "read" },
					],
				),
			).toEqual(expected);
		},
	);

	it("normalizes the legacy tenant comment action and excludes lifecycle mutations", () => {
		const listWork = {
			...listOrders,
			authority: "tedix_tenant" as const,
			callable: "work.list_work_items",
			name: "list_work_items",
			description: "List tenant Work Items",
		};
		expect(
			admitTools(
				[
					listWork,
					{
						...listWork,
						callable: "work.add_comment",
						name: "add_work_comment",
						description: "Add a tenant Work Item comment",
						annotations: { readOnlyHint: false },
						action: {
							prepareCallable: "work.list_work_item_events",
							convergeCallable: "work.list_work_item_events",
							confirmationTitle: "Add this Work comment?",
							confirmationLabel: "Add comment",
						},
					},
					{
						...listWork,
						callable: "work.complete_work_item",
						name: "complete_work_item",
						description: "Complete a Work Item",
					},
				],
				[{ toolId: "complete_work_item", writeCapability: "read" }],
			),
		).toEqual(["work.list_work_items", "work.add_work_item_comment"]);
	});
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
		...listOrders,
		callable: "acme.orders_get",
		name: "get_order",
		description: "Get an order",
		bind: { orderId: "$context.params.orderId" },
	};
	const boundWrite = {
		...updateOrder,
		bind: { orderId: "$context.entity.id" },
		action: {
			...updateOrder.action,
			convergeCallable: "acme.orders_get_after_update",
			prepareFields: ["orderId"],
			convergeFields: ["orderId"],
		},
	};
	const detail: Route = {
		id: "order_detail",
		match: { pathname: "/orders/:orderId", routeKey: "order-detail" },
		tools: [boundRead, boundWrite],
	};
	const routed: PortableWebMcpProfile = {
		version: 1,
		routes: [
			{ id: "orders", match: { pathname: "/orders" }, tools: [listOrders] },
			detail,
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
			"acme.orders_get": { orderId: "42" },
			"acme.orders_update": { orderId: "42" },
			"acme.orders_preview_update": { orderId: "42" },
			"acme.orders_get_after_update": { orderId: "42" },
		});
	});

	it.each([
		{
			reason: "pathname outside the selected route",
			override: { routeId: "orders" },
		},
		{ reason: "missing bound entity", override: { entity: undefined } },
		{ reason: "wrong route key", override: { routeKey: "another" } },
		{
			reason: "params that disagree with the path",
			override: { params: { orderId: "43" } },
		},
		{
			reason: "query string in the pathname",
			override: { pathname: "/orders/42?orderId=43" },
		},
	])("denies $reason", ({ override }) => {
		expect(
			resolveProviderRouteAssertion(routed, { ...assertion, ...override }),
		).toBeNull();
	});

	it("denies a confirmed action projection that drops its signed target", () => {
		const unsafe = {
			...routed,
			routes: [
				{
					...detail,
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
