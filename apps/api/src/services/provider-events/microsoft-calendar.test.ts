import { it, expect, vi } from "vite-plus/test";
import { microsoftCalendarAdapter } from "./microsoft-calendar";
import type { Subscription } from "./types";

it("validates selected calendar before standing monitoring", async () => {
	const request = vi
		.fn()
		.mockResolvedValue(Response.json({ id: "calendar-id" }));
	await microsoftCalendarAdapter(request).validateResource("vault", {
		resourceKey: "calendar-id",
	} as Subscription);
	expect(request.mock.calls[0][0]).toContain(encodeURIComponent("calendar-id"));
	request.mockResolvedValue(Response.json({ id: "another-calendar" }));
	await expect(
		microsoftCalendarAdapter(request).validateResource("vault", {
			resourceKey: "calendar-id",
		} as Subscription),
	).rejects.toThrow("Selected calendar unavailable");
});

it.each([
	{ body: "null", contentType: "application/json" },
	{ body: "<html>Service unavailable</html>", contentType: "text/html" },
])(
	"reports adapter errors for a 200 $contentType response",
	async ({ body, contentType }) => {
		const request = vi.fn(async () => {
			return new Response(body, { headers: { "Content-Type": contentType } });
		});
		const adapter = microsoftCalendarAdapter(request);
		const subscription = { resourceKey: "calendar-id" } as Subscription;

		await expect(
			adapter.validateResource("vault", subscription),
		).rejects.toThrow("Selected calendar unavailable");
		await expect(
			adapter.register(
				"vault",
				subscription,
				"channel",
				"secret",
				"https://example.com/webhook",
			),
		).rejects.toThrow("Invalid Graph subscription response");
	},
);
