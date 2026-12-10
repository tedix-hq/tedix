import { describe, expect, it, vi } from "vite-plus/test";
import {
	bindPortableToolArguments,
	createSameOriginPortableToolCaller,
	executePortableTool,
} from "./portable-profile";

describe("createSameOriginPortableToolCaller", () => {
	it("rejects callables that could escape the generated expression", async () => {
		const call = createSameOriginPortableToolCaller({
			fetch: vi.fn() as unknown as typeof fetch,
		});
		await expect(
			call({ callable: "os.list();globalThis.bad", args: {} }),
		).rejects.toThrow("Invalid portable callable");
	});
});

describe("executePortableTool", () => {
	const tool = {
		callable: "acme.orders_update",
		name: "update_order",
		description: "Update an order",
		inputSchema: {},
		action: {
			prepareCallable: "acme.orders_preview_update",
			convergeCallable: "acme.orders_get",
			confirmationTitle: "Update this order?",
			confirmationLabel: "Update order",
		},
		annotations: { readOnlyHint: false },
	};
	it("never calls the writer when confirmation is cancelled", async () => {
		const calls: string[] = [];
		await expect(
			executePortableTool({
				tool,
				args: { orderId: "42" },
				call: async (callable) => {
					calls.push(callable);
					return { orderId: "42" };
				},
				confirm: async () => false,
			}),
		).resolves.toEqual({ status: "cancelled", changed: false });
		expect(calls).toEqual(["acme.orders_preview_update"]);
	});
});

describe("Portable WebMCP profiles", () => {
	it("overwrites agent arguments with bound route and context values", () => {
		expect(
			bindPortableToolArguments({
				args: { orderId: "attacker", limit: 5 },
				bindings: { orderId: "$route.orderId", revision: "$context.revision" },
				context: { pathname: "/m/order/42", revision: "r7" },
				routeParams: { orderId: "42" },
			}),
		).toEqual({ orderId: "42", limit: 5, revision: "r7" });
	});
});
