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

const unreachableRooms = {
	getByName: () => ({
		fetch: async () => {
			throw new Error("room unavailable");
		},
	}),
} as unknown as DurableObjectNamespace;
const db = {} as never;

describe("telling a workspace that a file has a new revision", () => {
	beforeEach(() => {
		resetOutputRevisionNoticeCache();
		mocks.getOrganizationProfile.mockReset();
		mocks.getOrganizationProfile.mockResolvedValue({ slug: "blueharbor" });
	});

	it("never fails the save when the room cannot be reached", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		await expect(
			notifyOutputRevision(
				{ db, rooms: unreachableRooms, env: {} },
				{ organizationId: "org-1", workspaceId },
				notice,
			),
		).resolves.toBeUndefined();
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({ event: "notice.failed" }),
		);
		warn.mockRestore();
	});
});
