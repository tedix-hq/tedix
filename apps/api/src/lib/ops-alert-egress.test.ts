import { afterEach, expect, it, vi } from "vite-plus/test";
import { sendOpsAlert } from "./ops-alert-egress";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("logs a webhook failure as exception structure without its text", async () => {
	const canary = "https://hooks.example.test/secret-token";
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.stubGlobal(
		"fetch",
		vi.fn().mockRejectedValue(new TypeError(`fetch failed: ${canary}`)),
	);
	const res = await sendOpsAlert(
		{},
		{ subject: "s", text: "t", emailRecipients: "", webhookUrl: canary },
	);
	expect(res).toEqual({ emailed: false, webhookPosted: false });
	expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token");
	expect(warn).toHaveBeenCalledWith("[ops-alert] webhook channel failed", {
		exception: { type: "TypeError" },
	});
});

it("gives up on a webhook that never responds and logs the channel failure", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.stubGlobal(
		"fetch",
		vi.fn(
			(_url: string, init: RequestInit) =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
				}),
		),
	);
	const started = Date.now();
	const res = await sendOpsAlert(
		{},
		{
			subject: "s",
			text: "t",
			webhookUrl: "https://hooks.example.test/x",
			webhookTimeoutMs: 20,
		},
	);
	expect(Date.now() - started).toBeLessThan(2_000);
	expect(res).toEqual({ emailed: false, webhookPosted: false });
	expect(warn).toHaveBeenCalledWith(
		"[ops-alert] webhook channel failed",
		expect.anything(),
	);
});
