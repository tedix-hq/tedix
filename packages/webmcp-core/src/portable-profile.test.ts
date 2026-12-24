import { expect, it, vi } from "vite-plus/test";
import {
	bindPortableToolArguments,
	createSameOriginPortableToolCaller,
} from "./portable-profile";

it("rejects callables that could escape the generated expression before fetch", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>();
	const call = createSameOriginPortableToolCaller({ fetch });
	await expect(
		call({ callable: "os.list();globalThis.bad", args: {} }),
	).rejects.toThrow();
	expect(fetch).not.toHaveBeenCalled();
});

it("overwrites conflicting agent arguments with bound route and context values", () => {
	expect(
		bindPortableToolArguments({
			args: { orderId: "99", revision: "r1" },
			bindings: { orderId: "$route.orderId", revision: "$context.revision" },
			context: { pathname: "/m/order/42", revision: "r7" },
			routeParams: { orderId: "42" },
		}),
	).toEqual({ orderId: "42", revision: "r7" });
});
