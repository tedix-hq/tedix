import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import {
	AllWorkTable,
	allWorkQuery,
	sortWorkItems,
	TriageLink,
	triageCount,
} from "./work-items-view";

const item = (
	id: string,
	overrides: Partial<Parameters<typeof sortWorkItems>[0][number]> = {},
) => ({
	id,
	title: `Item ${id}`,
	disposition: "accepted" as const,
	priority: "normal" as const,
	projectId: null,
	parentWorkItemId: null,
	accountableOwnerType: null,
	accountableOwnerId: null,
	dueDate: null,
	deadline: null,
	executorType: null,
	executorId: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	...overrides,
});

describe("All work list", () => {
	it("shows what is holding Work and measures the two delivery intervals separately", () => {
		const landedAt = "2026-11-01T10:00:00Z";
		const verifiedAt = "2026-11-01T10:20:00Z";
		const attempt = {
			attemptId: "attempt",
			runtimeState: "finished" as const,
			workItemVersion: 4,
			outcome: "landed_unverified" as const,
			finishedAt: landedAt,
			delivery: {
				landedAt,
				verifiedAt: null,
				remaining: "Measure production scans",
			},
		};
		const html = renderToStaticMarkup(
			<AllWorkTable
				items={[
					item("audit", {
						dispatchState: "held",
						reviewerType: "user",
						reviewerId: "reviewer",
						latestAttempt: attempt,
					}),
					item("closed", {
						disposition: "completed",
						completedAt: "2026-11-01T10:23:00Z",
						latestAttempt: {
							...attempt,
							outcome: "succeeded",
							finishedAt: verifiedAt,
							delivery: { landedAt, verifiedAt, remaining: null },
						},
					}),
				]}
				projectNames={new Map()}
				principalNames={new Map([["user:reviewer", "Dana Verifier"]])}
			/>,
		);
		for (const label of [
			"Unblock verification",
			"Dana Verifier",
			"Measure production scans",
			"Landed to verified · 20m",
			"Verified to closed · 3m",
		])
			expect(html).toContain(label);
	});

	it("sorts by priority, then the nearest due date, undated last", () => {
		const sorted = sortWorkItems([
			item("low-soon", { priority: "low", dueDate: "2026-11-02" }),
			item("high-undated", { priority: "high" }),
			item("high-late", { priority: "high", dueDate: "2026-12-01" }),
			item("high-soon", { priority: "high", deadline: "2026-11-20" }),
			item("critical", { priority: "urgent" }),
			item("medium", {}),
		]);
		expect(sorted.map((row) => row.id)).toEqual([
			"critical",
			"high-soon",
			"high-late",
			"high-undated",
			"medium",
			"low-soon",
		]);
	});

	it("leaves proposed work to Triage unless the status filter asks for it", () => {
		expect(allWorkQuery({})).toEqual({ excludeDisposition: "proposed" });
		expect(
			allWorkQuery({ project: "project-pine", executor: "codex" }),
		).toEqual({
			excludeDisposition: "proposed",
			projectId: "project-pine",
			executor: "codex",
		});
		for (const status of ["proposed", "accepted", "cancelled"] as const)
			expect(allWorkQuery({ status })).toEqual({ disposition: status });
	});

	it("links to Triage with how many proposals wait there", () => {
		const triage = {
			pagination: { total: 3 },
			queues: [{ count: 3 }, { count: 4 }],
		};
		expect(triageCount(triage, undefined)).toBe(7);
		expect(triageCount(triage, "project-pine")).toBe(3);
		expect(triageCount(undefined, undefined)).toBe(0);
		const link = renderToStaticMarkup(<TriageLink count={7} />);
		expect(link).toContain('href="/work?view=triage"');
		expect(link).toContain(">7 in triage</a>");
		expect(
			renderToStaticMarkup(<TriageLink count={3} project="project-pine" />),
		).toContain('href="/work?view=triage&amp;project=project-pine"');
		expect(renderToStaticMarkup(<TriageLink count={0} />)).toBe("");
	});

	it("shows status, project, owner, executor, priority and due date per item", () => {
		const html = renderToStaticMarkup(
			<AllWorkTable
				items={[
					item("cedar", {
						title: "Publish the cedar report",
						disposition: "proposed",
						priority: "urgent",
						projectId: "project-pine",
						accountableOwnerType: "user",
						accountableOwnerId: "user-1",
						dueDate: "2026-11-20",
						executorType: "external_agent",
						executorId: "claude-code",
					}),
					item("bare", { disposition: "cancelled" }),
					item("child", { parentWorkItemId: "cedar" }),
				]}
				projectNames={new Map([["project-pine", "Pine launch"]])}
				principalNames={new Map([["user:user-1", "Robin Example"]])}
			/>,
		);
		for (const text of [
			'href="/work/items/cedar"',
			"Publish the cedar report",
			"Proposed",
			'href="/work/projects/project-pine"',
			"Pine launch",
			"Robin Example",
			"Claude Code",
			"Urgent",
			"Fri 20 Nov",
			"Cancelled",
			"No project",
			"Not set",
			"No due date",
			"No epic",
			'href="/work/items/cedar"',
			"target",
			"Fri 20 Nov",
		])
			expect(html).toContain(text);
		expect(html).not.toMatch(/sprint|milestone/i);
		expect(html).not.toContain("w-max");
		const doc = new DOMParser().parseFromString(html, "text/html");
		const headers = [...doc.querySelectorAll("th")];
		expect(headers).toHaveLength(6);
		for (const header of headers)
			expect(header.getAttribute("scope")).toBe("col");
		expect(headers[0]?.getAttribute("data-sticky")).toBe("left");
		const projectCellLinks = [
			...doc.querySelectorAll("tbody tr td:nth-child(4) a"),
		];
		expect(projectCellLinks.length).toBeGreaterThanOrEqual(2);
		for (const link of projectCellLinks) {
			expect(link.className).toContain("sm:max-w-full");
			expect(link.className).toContain("sm:truncate");
		}
	});
});
