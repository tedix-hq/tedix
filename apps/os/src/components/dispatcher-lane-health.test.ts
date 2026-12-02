import type { DispatcherHealthReport } from "@tedix/api-contract/schemas/dispatcher-health";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import {
	DutyQuotaHeadroom,
	nativeActivityLabel,
} from "./dispatcher-lane-health";

const now = Date.parse("2026-11-04T20:00:00.000Z");

test("separates old provider progress from dispatcher heartbeats", () => {
	expect(
		nativeActivityLabel(
			{
				state: "provider_waiting",
				observedAt: "2026-11-04T19:55:00.000Z",
			},
			now,
		),
	).toContain("dispatcher heartbeat is separate");
});

test("shows running tools, approval waits, and bounded recovery distinctly", () => {
	expect(
		nativeActivityLabel(
			{
				state: "tool_pending",
				observedAt: "2026-11-04T19:59:50.000Z",
				tool: "shell",
			},
			now,
		),
	).toContain("Tool call pending: shell");
	expect(
		nativeActivityLabel(
			{
				state: "tool_running",
				observedAt: "2026-11-04T19:59:50.000Z",
				tool: "shell",
			},
			now,
		),
	).toContain("Tool running: shell");
	expect(
		nativeActivityLabel(
			{
				state: "approval_wait",
				observedAt: "2026-11-04T19:59:50.000Z",
			},
			now,
		),
	).toContain("Waiting for tool approval");
	expect(
		nativeActivityLabel(
			{
				state: "provider_stalled",
				observedAt: "2026-11-04T19:59:50.000Z",
			},
			now,
		),
	).toContain("fresh recovery scheduled");
});

test("renders 5-hour and Weekly subscription quota headroom and reset timestamps on runner lanes", () => {
	const reset5h = "2026-11-04T22:00:00.000Z";
	const resetWeekly = "2026-11-09T20:00:00.000Z";
	const lane = {
		reporterId: "host-1",
		executor: "claude-code",
		lane: "lane-claude",
		running: true,
		observedAt: "2026-11-04T19:59:50.000Z",
		reportedAt: "2026-11-04T19:59:55.000Z",
		lastAdmissionAt: null,
		topReason: null,
		ageSeconds: 5,
		staleAfterSeconds: 300,
		stale: false,
		quota: {
			planType: "pro",
			fiveHour: { usedPercent: 25, resetsAt: reset5h },
			weekly: { usedPercent: 60, resetsAt: resetWeekly },
		},
	} as unknown as DispatcherHealthReport;

	const html = renderToStaticMarkup(
		createElement(DutyQuotaHeadroom, { lane, now }),
	);
	expect(html).toContain("Pro plan");
	expect(html).toContain("5-hour: 75% left");
	expect(html).toContain("resets");
	expect(html).toContain("in 2h");
	expect(html).toContain(`dateTime="${reset5h}"`);
	expect(html).toContain("Weekly: 40% left");
	expect(html).toContain("in 5d");
	expect(html).toContain(`dateTime="${resetWeekly}"`);
});
