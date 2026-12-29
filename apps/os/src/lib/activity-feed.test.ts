import {
	ActivityFeedConfigSchema,
	ActivityFeedItemSchema,
} from "@tedix/api-contract/schemas/os-activity-feed";
import { EMPTY_FEED_PREFERENCES } from "@tedix/api-contract/utils/activity-feed";
import {
	focusSelection,
	rankFocusFeed,
} from "@tedix/api-contract/utils/focus-feed";
import { groupFocusFeed } from "@/components/focus-feed-normalization";
import { expect, it } from "vite-plus/test";
import { safeSource } from "@tedix/api-contract/utils/activity-feed";

it("links feed items only to app paths and http(s) sources", () => {
	expect(safeSource("/work/items/11111111-1111-4111-8111-111111111111")).toBe(
		true,
	);
	expect(safeSource("javascript:alert(1)")).toBe(false);
	expect(safeSource("//evil.example")).toBe(false);
});

it("keeps this week's unrecovered failures out of the lower-priority fold", () => {
	const now = new Date("2026-12-29T12:00:00Z");
	const result = (id: string, workItemId: string, at: string, done = false) =>
		ActivityFeedItemSchema.parse({
			id,
			actor: "Cedar",
			sentence: `${id} ended.`,
			source: `/work/items/${workItemId}`,
			projectId: null,
			workItemId,
			tediId: null,
			kind: "result",
			classId: `tedi:result:${done ? "succeeded" : "failed"}`,
			resultOutcome: done ? "succeeded" : "failed",
			importance: "high",
			at,
			dueAt: null,
			needsAction: false,
			stalled: !done,
			done,
			explanation: "",
			reactions: [],
		});
	const config = ActivityFeedConfigSchema.parse({
		version: 1,
		scope: "organization",
		projects: [],
	});
	const ranked = rankFocusFeed(
		[
			result(
				"still-failed",
				"00000000-0000-4000-8000-000000000001",
				"2026-12-29T09:00:00Z",
			),
			result(
				"failed-then-fixed",
				"00000000-0000-4000-8000-000000000002",
				"2026-12-29T09:00:00Z",
			),
			result(
				"fix",
				"00000000-0000-4000-8000-000000000002",
				"2026-12-29T10:00:00Z",
				true,
			),
			result(
				"long-ago",
				"00000000-0000-4000-8000-000000000003",
				"2026-12-01T09:00:00Z",
			),
		],
		config,
		EMPTY_FEED_PREFERENCES,
		now,
	);
	const feed = groupFocusFeed(
		ranked,
		focusSelection(ranked, [], now),
		EMPTY_FEED_PREFERENCES,
		now,
	);
	expect(feed.problems.map((item) => item.id)).toEqual(["still-failed"]);
	expect(feed.waiting.map((item) => item.id)).not.toContain("still-failed");
	expect(feed.waiting.map((item) => item.id)).toContain("long-ago");
});
