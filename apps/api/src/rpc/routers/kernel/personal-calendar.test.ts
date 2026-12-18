import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { App } from "@tedix/db/schema/apps";
import type { DbClient } from "@tedix/db/client";
const mocks = vi.hoisted(() => ({
	consent: vi.fn(),
	surfaces: vi.fn(),
	call: vi.fn(),
	requirement: vi.fn(),
}));
vi.mock("@tedix/db/queries/personal-request-consent", () => ({
	getPersonalRequestConsent: mocks.consent,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppsBySlugsWithTools: mocks.surfaces,
}));
vi.mock("../kernel-runtime/direct-read-catalog", () => ({
	directReadConnectionRequirement: mocks.requirement,
}));
vi.mock("../kernel-runtime/direct-read-mcp", () => ({
	callDirectReadMcp: mocks.call,
}));
import { readPersonalCalendar } from "./personal-calendar";
const now = Date.parse("2026-10-25T12:00:00Z");
const args = {
	db: {} as DbClient,
	env: {},
	organizationId: "org",
	userId: "caller",
	runId: "home",
	conversationId: "conversation",
	now,
	apps: [
		{
			id: "app",
			slug: "calendar",
			metadata: { mcpConfig: { connectionProviderId: "google-calendar" } },
		},
	] as App[],
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.consent.mockResolvedValue({
		actorId: "caller",
		timestamp: new Date(now),
		metadata: {
			requesterUserId: "caller",
			rootRunId: "home",
			conversationId: "conversation",
			expiresAt: new Date(now + 60000).toISOString(),
		},
	});
	mocks.surfaces.mockResolvedValue([
		{
			app: { organizationId: "org", slug: "calendar" },
			tools: [
				{
					toolId: "list_events",
					enabled: true,
					annotations: { readOnlyHint: true },
					config: { mcpToolName: "list_events", auth: { type: "connection" } },
				},
			],
		},
	]);
	mocks.requirement.mockReturnValue({
		providerId: "google-calendar",
		tokenScope: "user",
	});
	mocks.call.mockResolvedValue({
		events: [{ summary: "Ada", start: { dateTime: "2026-10-24T12:00:00Z" } }],
	});
});
describe("personal calendar context", () => {
	it("reads a bounded dated slice through the existing gateway as the admitted caller", async () => {
		expect(JSON.parse(await readPersonalCalendar(args))).toEqual({
			source: "connected_calendar",
			app: "calendar",
			observedAt: new Date(now).toISOString(),
			result: {
				events: [
					{ summary: "Ada", start: { dateTime: "2026-10-24T12:00:00Z" } },
				],
			},
		});
		expect(mocks.call).toHaveBeenCalledWith(
			expect.objectContaining({
				actingUserId: "caller",
				method: "tools/call",
				params: {
					name: "list_events",
					arguments: expect.objectContaining({
						calendarId: "primary",
						maxResults: 25,
						timeMin: "2026-10-18T12:00:00.000Z",
						timeMax: "2026-11-01T12:00:00.000Z",
					}),
				},
			}),
		);
	});
	it("keeps oversized calendar results parseable and signals truncation", async () => {
		const start = { dateTime: "2026-10-24T12:00:00Z" };
		const description = '"\\\n\u0000'.repeat(2000);
		mocks.call.mockResolvedValue({
			events: Array.from({ length: 25 }, () => ({
				summary: "Ada",
				start,
				description,
			})),
		});

		const output = await readPersonalCalendar(args);
		expect(output.length).toBeLessThanOrEqual(6000);
		expect(JSON.parse(output)).toMatchObject({
			source: "connected_calendar",
			app: "calendar",
			observedAt: new Date(now).toISOString(),
			truncated: true,
			result: {
				events: expect.arrayContaining([
					{ summary: "Ada", start, description: expect.any(String) },
				]),
			},
		});
	});
	it("does not read without human admission", async () => {
		mocks.consent.mockResolvedValue(null);
		expect(await readPersonalCalendar(args)).toContain(
			"no active personal request admission",
		);
		expect(mocks.call).not.toHaveBeenCalled();
		expect(mocks.surfaces).not.toHaveBeenCalled();
	});
	it("does not substitute tenant or hybrid account credentials", async () => {
		mocks.requirement.mockReturnValue({
			providerId: "google-calendar",
			tokenScope: "either",
		});
		expect(await readPersonalCalendar(args)).toContain(
			"no reviewed personal event reader",
		);
		expect(mocks.call).not.toHaveBeenCalled();
	});
	it("returns a fixed gateway failure message and logs only exception topology", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mocks.call.mockRejectedValue(
			new Error("Gateway response contains internal details", {
				cause: new TypeError("Internal gateway cause"),
			}),
		);
		try {
			expect(await readPersonalCalendar(args)).toBe(
				"Calendar read unavailable.",
			);
			expect(warn.mock.calls).toEqual([
				[
					{
						component: "kernel.personal_calendar",
						event: "read_failed",
						exception: { type: "Error", cause: { type: "TypeError" } },
					},
				],
			]);
		} finally {
			warn.mockRestore();
		}
	});
});
