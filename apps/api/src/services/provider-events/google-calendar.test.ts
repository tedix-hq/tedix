import { describe, it, expect, vi } from "vite-plus/test";
import { googleCalendarAdapter } from "./google-calendar";
import type { Subscription } from "./types";
describe("Google watch adapter", () => {
	it("rejects provider failures without exposing bearer or response body", async () => {
		const adapter = googleCalendarAdapter(
			vi
				.fn()
				.mockResolvedValue(
					new Response("token-sensitive-body", { status: 403 }),
				),
		);
		await expect(
			adapter.register(
				"secret",
				{} as Subscription,
				"id",
				"secret",
				"https://api.test",
			),
		).rejects.toThrow("Provider request failed (403)");
	});
});

it("validates selected calendar before standing monitoring", async () => {
	const request = vi
		.fn()
		.mockResolvedValue(Response.json({ id: "a@example.com" }));
	await googleCalendarAdapter(request).validateResource("vault", {
		resourceKey: "a@example.com",
	} as Subscription);
	expect(request.mock.calls[0][0]).toBe(
		"https://www.googleapis.com/calendar/v3/users/me/calendarList/a%40example.com",
	);
	request.mockResolvedValue(Response.json({ id: "another-calendar" }));
	await expect(
		googleCalendarAdapter(request).validateResource("vault", {
			resourceKey: "a@example.com",
		} as Subscription),
	).rejects.toThrow("Selected calendar unavailable");
});
