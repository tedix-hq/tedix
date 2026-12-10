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
