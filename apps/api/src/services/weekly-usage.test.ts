import { describe, expect, it } from "vite-plus/test";
import { buildWeeklyUsage, usageWeek } from "./weekly-usage";

const window = {
	week: "2026-12-21",
	from: "2026-12-21T00:00:00.000Z",
	to: "2026-12-28T00:00:00.000Z",
};

const records: Parameters<typeof buildWeeklyUsage>[0] = {
	scope: "organization",
	window,
	userId: "owner",
	// The ledger holds 100 credits; the two runs' calls account for 70.
	credits: [
		{ userId: "owner", tediId: "nova", credits: 60 },
		{ userId: "member", tediId: "nova", credits: 30 },
		{ userId: null, tediId: null, credits: 10 },
	],
	charges: [
		{
			runId: "work-run",
			userId: "owner",
			tediId: "nova",
			workItemId: "task",
			workspaceId: null,
			credits: 50,
		},
		{
			runId: "turn",
			userId: "member",
			tediId: "nova",
			workItemId: null,
			workspaceId: "space",
			credits: 20,
		},
	],
	outcomes: {
		attempts: [
			{
				id: "attempt",
				runId: "work-run",
				workItemId: "task",
				outcome: "succeeded",
				runtimeState: "finished",
			},
		],
		home: [],
		skills: [],
		tedi: [],
	},
	turns: [
		{
			turnId: "turn",
			conversationId: "private",
			status: "cancelled",
			replied: false,
		},
	],
	homeReplies: [],
	results: {
		items: [
			{
				id: "task",
				title: "Send the report",
				disposition: "completed",
				completedAt: "2026-12-22T10:00:00.000Z",
				projectId: "project",
				projectName: "Reports",
			},
		],
		artifacts: [],
		outputs: [],
	},
	people: new Map([["member", "Sam"]]),
	tedis: new Map([["nova", "Nova"]]),
};

const sum = (rows: { credits: number }[]) =>
	rows.reduce((total, row) => total + row.credits, 0);

describe("weekly credit use", () => {
	it("keeps every split equal to the ledger and marks stopped runs", () => {
		const usage = buildWeeklyUsage(records);
		expect(usage.totalCredits).toBe(100);
		for (const rows of [usage.people, usage.tedis, usage.projects])
			expect(sum(rows)).toBe(100);
		expect(usage.projects.map((row) => [row.name, row.credits])).toEqual([
			["Reports", 50],
			[null, 50],
		]);
		expect(usage.totals.tasks).toBe(1);
		expect(usage.unsuccessful).toMatchObject({ count: 1, credits: 20 });
		// Another person's chat is never linked to its conversation.
		expect(usage.unsuccessful.runs[0]?.href).toBe("/chat?workspace=space");
	});

	it("starts the week on Monday and defaults to last week", () => {
		expect(usageWeek(undefined, new Date("2027-01-01T15:00:00Z")).week).toBe(
			"2026-12-21",
		);
		expect(usageWeek("2026-12-27", new Date()).week).toBe("2026-12-21");
	});
});
