import type {
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { describe, expect, it } from "vite-plus/test";
import { defaultWorkTab } from "./work-page";
import { inProgressHeadline, inProgressRows } from "./work-in-progress";

const VIEWER = "user_viewer";

function item(
	id: string,
	patch: Partial<WorkMapItem> & { signals?: WorkMapSignal[] } = {},
): WorkMapItem {
	return {
		id,
		title: id,
		disposition: "accepted",
		priority: "normal",
		parentId: null,
		projectId: null,
		objectiveId: null,
		executor: "claude-code",
		attemptState: null,
		lastEventAt: null,
		signals: [],
		...patch,
	};
}

function signal(
	kind: WorkMapSignal["kind"],
	actorId: string,
	reason = `${kind} reason`,
): WorkMapSignal {
	return {
		kind,
		reason,
		since: null,
		actor: { type: "user", id: actorId },
	};
}

describe("In progress groups", () => {
	it("puts each accepted task in exactly one group and leaves proposed work to Needs you", () => {
		const rows = inProgressRows(
			{
				items: [
					item("running", { attemptState: "running" }),
					item("stalled-but-running", {
						attemptState: "running",
						signals: [signal("stalled", "user_other")],
					}),
					item("mine", { signals: [signal("waiting_on_person", VIEWER)] }),
					item("someone-else", {
						signals: [signal("waiting_on_person", "user_other")],
					}),
					item("blocked", {
						signals: [signal("blocked", "user_other", "Waits for “Login”.")],
					}),
					item("unassigned", { executor: null }),
					item("proposed", { disposition: "proposed" }),
				],
			},
			VIEWER,
		);
		expect(rows.map((row) => [row.id, row.group, row.reason])).toEqual([
			["running", "working", null],
			// An agent that stopped reporting is not working.
			["stalled-but-running", "stuck", "stalled reason"],
			["mine", "waiting", "waiting_on_person reason"],
			["someone-else", "stuck", "waiting_on_person reason"],
			["blocked", "queued", "Waits for “Login”."],
			["unassigned", "queued", "Nobody is assigned to do it yet."],
		]);
		expect(inProgressHeadline(rows, 9)).toBe(
			"1 agent working · 0 ready to start · 6 tasks in progress · 9 need you",
		);
	});

	it("calls queued Work ready only when readiness says so, and shows why the rest cannot start", () => {
		const rows = inProgressRows(
			{
				items: [
					item("runnable"),
					item("dated"),
					item("unreadable"),
					item("loading"),
				],
			},
			VIEWER,
			new Map([
				["runnable", { ready: true, reason: null }],
				["dated", { ready: false, reason: "Waits for its start date." }],
				["unreadable", { ready: false, reason: null }],
			]),
		);
		expect(rows.map((row) => [row.id, row.group, row.reason])).toEqual([
			["runnable", "ready", "Waiting for Claude Code to pick it up."],
			["dated", "queued", "Waits for its start date."],
			["unreadable", "queued", "Waiting for Claude Code to pick it up."],
			["loading", "queued", "Checking whether it can start."],
		]);
		expect(inProgressHeadline(rows, null)).toBe(
			"0 agents working · 1 ready to start · 4 tasks in progress",
		);
	});

	it("opens Needs you only when something waits, and waits for the count first", () => {
		expect(defaultWorkTab({ ready: false, total: 3 })).toBeUndefined();
		expect(defaultWorkTab({ ready: true, total: 3 })).toBe("needs-you");
		expect(defaultWorkTab({ ready: true, total: 0 })).toBe("in-progress");
	});
});
