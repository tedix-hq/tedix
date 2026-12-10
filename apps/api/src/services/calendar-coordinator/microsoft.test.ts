import { describe, it, expect, vi } from "vite-plus/test";
import {
	microsoftCalendarAdapter,
	microsoftEvent,
	microsoftNextLink,
} from "./microsoft";
import { removalConfirmed, type Action } from "./types";
const action: Action = {
	id: "a",
	kind: "create",
	sourceKey: "s",
	sourceRouteKey: "source",
	sourceEventId: "event",
	sourceRevision: "r",
	destinationKey: "a",
	destinationEventId: "id",
	expectedDestinationRevision: null,
	ownership: "marker",
	before: null,
	after: { start: "2026-10-03T10:00:00Z", end: "2026-10-03T11:00:00Z" },
};
describe("Microsoft calendar adapter", () => {
	it("uses conditional PATCH for update and private free release, never physical DELETE", async () => {
		const raw = {
			id: "id",
			"@odata.etag": "next",
			start: { dateTime: "2026-10-03T10:00:00Z", timeZone: "UTC" },
			end: { dateTime: "2026-10-03T11:00:00Z", timeZone: "UTC" },
		};
		const fetcher = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(JSON.stringify(raw)));
		try {
			const adapter = microsoftCalendarAdapter("token");
			const change = {
				...action,
				expectedDestinationRevision: "old",
				before: action.after,
			};
			await adapter.update({ calendarId: "calendar" } as any, change);
			fetcher.mockResolvedValue(new Response(JSON.stringify(raw)));
			await adapter.remove({ calendarId: "calendar" } as any, change);
			for (const call of fetcher.mock.calls) {
				expect(call[1]?.method).toBe("PATCH");
				expect(new Headers(call[1]?.headers).get("If-Match")).toBe("old");
			}
			const body = JSON.parse(fetcher.mock.calls[1]![1]!.body as string);
			expect(body).toMatchObject({
				showAs: "free",
				sensitivity: "private",
				isReminderOn: false,
				attendees: [],
			});
			expect(body.singleValueExtendedProperties[0].value).toBe("marker");
			const released = microsoftEvent({ ...raw, ...body });
			expect(removalConfirmed(adapter, released, change)).toBe(true);
			expect(
				removalConfirmed(adapter, { ...released, revision: "old" }, change),
			).toBe(false);
			expect(
				removalConfirmed(adapter, { ...released, ownership: "other" }, change),
			).toBe(false);
			expect(
				removalConfirmed(
					adapter,
					{ ...released, releasedBlocker: false },
					change,
				),
			).toBe(false);
			expect(removalConfirmed(adapter, null, change)).toBe(false);
		} finally {
			fetcher.mockRestore();
		}
	});
	it("rejects bearer exfiltration nextLinks and changed calendar paths", () => {
		expect(() =>
			microsoftNextLink(
				"https://evil.invalid/v1.0/me/calendarView",
				"/v1.0/me/calendarView",
			),
		).toThrow("Unsafe");
		expect(() =>
			microsoftNextLink(
				"https://graph.microsoft.com/v1.0/me/other",
				"/v1.0/me/calendarView",
			),
		).toThrow("Unsafe");
	});
});
