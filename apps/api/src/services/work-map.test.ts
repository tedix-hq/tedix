import { describe, expect, it } from "vite-plus/test";
import type { WorkMapSnapshot } from "@tedix/db/queries/work-items/map";
import { buildWorkMap } from "./work-map";

const NOW = Date.parse("2026-11-06T09:00:00.000Z");
const at = (secondsAgo: number) =>
	new Date(NOW - secondsAgo * 1000).toISOString();

function item(
	id: string,
	extra: Partial<WorkMapSnapshot["items"][number]> = {},
): WorkMapSnapshot["items"][number] {
	return {
		id,
		title: `Item ${id}`,
		disposition: "accepted",
		priority: "normal",
		projectId: "p1",
		objectiveId: null,
		workClass: null,
		parentId: "epic",
		ownerType: "user",
		ownerId: "u-owner",
		stewardType: null,
		stewardId: null,
		createdAt: at(86_400 * 3),
		acceptedAt: at(86_400 * 3),
		executor: "codex",
		laneState: null,
		lastEventAt: at(3600),
		lastEventType: "comment",
		lastComment: null,
		attemptState: null,
		...extra,
	};
}

const empty: WorkMapSnapshot = {
	items: [],
	truncated: false,
	epics: [],
	childCounts: [],
	projects: [
		{ id: "p1", name: "EU", objectiveId: "o1", ownerUserId: "u-lead" },
	],
	objectives: [{ id: "o1", title: "EU customers" }],
	interactions: [],
	relations: [],
	claims: [],
	heartbeats: [],
	excludedIds: [],
};

describe("buildWorkMap", () => {
	it("detaches kept rows from a withheld parent instead of leaking its id", () => {
		const map = buildWorkMap(
			{
				...empty,
				excludedIds: ["secret-epic"],
				items: [item("a", { parentId: "secret-epic" })],
				epics: [
					{
						id: "epic",
						title: "Epic: EU data layout",
						disposition: "accepted",
						projectId: "p1",
						objectiveId: null,
						parentId: "secret-epic",
					},
				],
				relations: [{ fromId: "secret-epic", toId: "a", type: "blocks" }],
				claims: [{ workItemId: "secret-epic", resourceKey: "file:x" }],
			},
			{ organizationId: "org_a", now: NOW, stalledAfterHours: 12 },
		);
		expect(map.items[0]?.parentId).toBeNull();
		expect(map.epics[0]?.parentId).toBeNull();
		expect(JSON.stringify(map)).not.toContain("secret-epic");
	});
});
