import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

it("wakes the checker once per idle spell, without passing the credential, and never fails the call", async () => {
	const { wakeGatewayChecks } = await import("./gateway-checks-wake");
	const fetch = vi.fn().mockRejectedValue(new Error("checker is down"));
	const background: Promise<unknown>[] = [];
	const call = (headers: Record<string, string>) =>
		wakeGatewayChecks(
			new Request("https://connect.mcp.example/mcp", {
				method: "POST",
				headers,
			}),
			{ GATEWAY_AUTH: { fetch } as unknown as Fetcher },
			{ waitUntil: (promise) => void background.push(promise) },
		);
	const signedIn = { Authorization: "Bearer secret" };

	call({});
	call({ ...signedIn, "X-Service-Binding": "true" });
	expect(fetch).not.toHaveBeenCalled();

	call(signedIn);
	vi.advanceTimersByTime(29_000);
	call(signedIn);
	vi.advanceTimersByTime(29_000);
	call(signedIn);
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(fetch.mock.calls)).not.toContain("secret");

	vi.advanceTimersByTime(30_000);
	call(signedIn);
	expect(fetch).toHaveBeenCalledTimes(2);
	await expect(Promise.all(background)).resolves.toBeDefined();
});
