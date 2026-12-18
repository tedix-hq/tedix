import { ActivityFeedItemSchema } from "@tedix/api-contract/schemas/os-activity-feed";
import { afterEach, expect, it } from "vite-plus/test";
import { activityDays } from "./feed-timeline";
import { setOsFormattingPreferences } from "./format";
import { dayHeading } from "./time";

afterEach(() => {
	setOsFormattingPreferences({ locale: null, timezone: null });
});

it("labels the previous calendar day Yesterday at 00:30 after spring-forward", () => {
	const timeZone = "America/New_York";
	setOsFormattingPreferences({ locale: "en-US", timezone: timeZone });
	const now = new Date("2026-03-09T00:30:00-04:00");
	const item = ActivityFeedItemSchema.parse({
		id: "event:spring-forward",
		actor: "Cedar",
		sentence: "Activity on the spring-forward day",
		source: "/work/example",
		projectId: null,
		workItemId: null,
		tediId: null,
		kind: "signal",
		classId: "update",
		importance: "normal",
		at: "2026-03-08T16:00:00Z",
		dueAt: null,
		needsAction: false,
		stalled: false,
		done: false,
		explanation: "Activity recorded at noon local time",
		reactions: [],
	});

	expect([
		dayHeading(item.at, now),
		activityDays([item], timeZone, now)[0]?.label,
	]).toEqual(["Yesterday", "Yesterday"]);
});
