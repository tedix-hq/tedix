import { expect, it, vi } from "vite-plus/test";
import { joinOrStartLoad } from "./request-owned-load";

it("evicts an abandoned load and shares one replacement among its joiners", async () => {
	const abandoned = Promise.reject<string>(
		new Error(
			"This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag",
		),
	);
	const loads = new Map([["app", abandoned]]);
	const replacement = Promise.resolve("fresh");
	const start = vi.fn(() => {
		loads.set("app", replacement);
		return replacement;
	});

	const first = joinOrStartLoad(loads, "app", start);
	const second = joinOrStartLoad(loads, "app", start);
	await expect(Promise.all([first, second])).resolves.toEqual([
		"fresh",
		"fresh",
	]);
	expect(start).toHaveBeenCalledOnce();
	expect(loads.get("app")).toBe(replacement);
});

it("does not restart a join for an ordinary upstream failure", async () => {
	const failure = new Error("upstream unavailable");
	const loads = new Map([["app", Promise.reject<string>(failure)]]);
	const start = vi.fn(async () => "fresh");

	await expect(joinOrStartLoad(loads, "app", start)).rejects.toBe(failure);
	expect(start).not.toHaveBeenCalled();
});
