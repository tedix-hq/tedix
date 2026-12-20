import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ getOrganizationProfile: vi.fn() }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationProfile: mocks.getOrganizationProfile,
}));

import {
	notifyOutputRevision,
	resetOutputRevisionNoticeCache,
} from "./output-revision-notice";

const notice = {
	outputId: "33333333-3333-4333-8333-333333333333",
	revisionId: "44444444-4444-4444-8444-444444444444",
	revision: 8,
};
const workspaceId = "11111111-1111-4111-8111-111111111111";

function roomsWithFetch(fetch: (request: Request) => Promise<Response>) {
	return { getByName: () => ({ fetch }) } as unknown as DurableObjectNamespace;
}
const db = {} as never;
const output = { organizationId: "org-1", workspaceId };

describe("telling a workspace that a file has a new revision", () => {
	beforeEach(() => {
		resetOutputRevisionNoticeCache();
		mocks.getOrganizationProfile.mockReset();
		mocks.getOrganizationProfile.mockResolvedValue({ slug: "blueharbor" });
	});

	it("posts the revision and clears the deadline after the room acknowledges it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.useFakeTimers();
		try {
			const fetch = vi.fn(
				async (_request: Request) => new Response(null, { status: 204 }),
			);
			await notifyOutputRevision(
				{ db, rooms: roomsWithFetch(fetch), env: {} },
				output,
				notice,
			);
			const request = fetch.mock.calls[0]![0];
			expect(request.method).toBe("POST");
			expect(new URL(request.url).pathname).toBe("/__internal/output-revision");
			expect(await request.json()).toEqual(notice);
			await vi.advanceTimersByTimeAsync(1_500);
			expect(request.signal.aborted).toBe(false);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			warn.mockRestore();
		}
	});

	it.each([
		{
			fetch: async () => {
				throw new Error("room unavailable");
			},
			details: { reason: "room_request_failed", errorName: "Error" },
		},
		{
			fetch: async () => new Response("private response", { status: 503 }),
			details: {
				reason: "room_http_error",
				errorName: "HttpError",
				status: 503,
			},
		},
	])(
		"logs safe metadata for a failed delivery and resolves",
		async ({ fetch, details }) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				await notifyOutputRevision(
					{ db, rooms: roomsWithFetch(fetch), env: {} },
					output,
					notice,
				);
				expect(warn.mock.calls).toEqual([
					[
						{
							component: "os-output-revision-notice",
							event: "notice.failed",
							outcome: "skipped",
							...details,
						},
					],
				]);
			} finally {
				warn.mockRestore();
			}
		},
	);
});
