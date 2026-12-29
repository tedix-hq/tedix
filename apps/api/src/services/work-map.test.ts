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
		startAt: null,
		executorType: "external_agent",
		tediName: null,
		executor: "codex",
		laneState: null,
		lastEventAt: at(3600),
		lastEventType: "comment",
		lastComment: null,
		attemptState: null,
		creditStopped: false,
		...extra,
	};
}

const empty: WorkMapSnapshot = {
	items: [],
	truncated: false,
	epics: [],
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

function heartbeats(
	reporterId: string,
	reportedAt: string,
	topReason: string | null = null,
): WorkMapSnapshot["heartbeats"] {
	const runner = {
		reporterId,
		executor: "t3",
		lane: "primary",
		running: true,
		reportedAt,
		topReason,
		topReasonCount: topReason ? 3 : null,
		dutyState: null,
		dutyProblem: null,
		runningTasks: null,
	};
	return [runner, { ...runner, lane: "supervisor" }];
}

describe("buildWorkMap", () => {
	it("shows a credit stop immediately instead of waiting for inactivity", () => {
		const { notMoving } = buildWorkMap(
			{
				...empty,
				items: [
					item("failed", { creditStopped: true, attemptState: "failed" }),
				],
			},
			{ organizationId: "org_a", now: NOW, stalledAfterHours: 12 },
		);
		expect(notMoving[0]?.blocker).toBe(
			"There aren’t enough Tedix credits left for this task.",
		);
	});
	it("keeps useful details without exposing raw runner errors after reporting stops", () => {
		const detail = "A blocking dependency is non-terminal";
		const { lanes } = buildWorkMap(
			{
				...empty,
				heartbeats: [
					...heartbeats(
						"blocked",
						at(600),
						`This Work revision has a retained receipt or retry deadline: Error: Admission not ready: [{"code":"dependencies_blocked","detail":"${detail}"}]`,
					),
					...heartbeats(
						"failed",
						at(600),
						"Error: Admission returned no live lease",
					),
				],
			},
			{ organizationId: "org_a", now: NOW, stalledAfterHours: 12 },
		);
		const runners = lanes.filter((lane) => lane.kind === "runner");
		expect(
			runners.find((lane) => lane.reporterId === "blocked")?.reason,
		).toContain(detail);
		expect(
			runners.find((lane) => lane.reporterId === "failed")?.reason,
		).toContain("3×");
		expect(lanes.map((lane) => lane.reason).join(" ")).not.toMatch(
			/unknown|admission|dependencies_blocked|no live lease/i,
		);
	});

	it("names a quiet tedi and waits for scheduled work to become eligible", () => {
		const quiet = { lastEventAt: at(86_400) };
		const { items } = buildWorkMap(
			{
				...empty,
				items: [
					item("named", {
						...quiet,
						executorType: "tedi",
						executor: "private-id",
						tediName: "My Tedi",
					}),
					item("scheduled", { ...quiet, startAt: at(-60) }),
					item("due", { ...quiet, startAt: at(0) }),
				],
			},
			{ organizationId: "org_a", now: NOW, stalledAfterHours: 12 },
		);
		const stalled = (id: string) =>
			items
				.find((row) => row.id === id)
				?.signals.find((signal) => signal.kind === "stalled");
		expect(stalled("named")?.reason).toContain("My Tedi");
		expect(stalled("named")?.reason).not.toMatch(/computer|private-id/);
		expect(stalled("scheduled")).toBeUndefined();
		expect(stalled("due")).toBeDefined();
	});

	it("does not call an executor offline while one of its runner lanes is up", () => {
		const stalled = (heartbeats: WorkMapSnapshot["heartbeats"]) =>
			buildWorkMap(
				{
					...empty,
					items: [item("a", { executor: "t3", lastEventAt: at(86_400 * 2) })],
					heartbeats,
				},
				{ organizationId: "org_a", now: NOW, stalledAfterHours: 12 },
			).items[0]?.signals.find((signal) => signal.kind === "stalled")?.reason;
		const stale = heartbeats("old-reporter", at(86_400));
		expect(stalled(stale)).toContain("offline");
		expect(
			stalled([...stale, ...heartbeats("live-reporter", at(2))]),
		).not.toContain("offline");
	});

	it("links only requests the viewing tedi can open while keeping waiting signals", () => {
		const request = {
			createdAt: at(3600),
			targetType: "user" as const,
			targetId: "u-owner",
			creatorType: "system" as const,
			creatorId: "tedix",
		};
		const map = buildWorkMap(
			{
				...empty,
				items: [item("a"), item("b"), item("c")],
				interactions: [
					{
						...request,
						id: "other",
						subject: "Owner question",
						workItemId: "a",
					},
					{
						...request,
						id: "received",
						subject: "Received",
						workItemId: "b",
						targetType: "tedi",
						targetId: "tedi-viewer",
					},
					{
						...request,
						id: "sent",
						subject: "Sent",
						workItemId: "c",
						creatorType: "tedi",
						creatorId: "tedi-viewer",
					},
				],
			},
			{
				organizationId: "org_a",
				now: NOW,
				stalledAfterHours: 12,
				viewerTediId: "tedi-viewer",
			},
		);
		expect(map.items.find(({ id }) => id === "a")?.signals).toContainEqual(
			expect.objectContaining({ kind: "waiting_on_person" }),
		);
		expect(map.items.find(({ id }) => id === "b")?.signals).toContainEqual(
			expect.objectContaining({
				kind: "waiting_on_agent",
				interactionId: "received",
			}),
		);
		expect(map.items.find(({ id }) => id === "b")?.signals).not.toContainEqual(
			expect.objectContaining({ kind: "waiting_on_person" }),
		);
		expect(JSON.stringify(map)).not.toContain("Owner question");
		expect(
			map.notMoving.map(({ workItemId, interactionId }) => [
				workItemId,
				interactionId,
			]),
		).toEqual(
			expect.arrayContaining([
				["a", undefined],
				["b", "received"],
				["c", "sent"],
			]),
		);
	});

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
						childCounts: {},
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
