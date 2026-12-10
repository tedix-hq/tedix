import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { TooltipProvider } from "@/components/kumo/tooltip";
import { workHomeSearch } from "@/lib/work-home-search";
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

	it.each(["Mira Verifier", undefined])(
		"uses a name or a neutral fallback for the independent reviewer (%s)",
		(name) => {
			const id = "5eed0046-0000-4000-8000-000000000046";
			const html = renderToStaticMarkup(
				<AllWorkTable
					items={[
						item("reviewed", {
							handedInAt: "2026-11-01T10:00:00Z",
							reviewWorkItemId: "review-work",
							reviewExecutorId: id,
						}),
					]}
					projectNames={new Map()}
					principalNames={new Map(name ? [[`external_agent:${id}`, name]] : [])}
				/>,
			);
			expect(html).toContain("Awaiting review");
			expect(html).toContain(name ?? "Owner name unavailable");
			expect(html).not.toContain("5eed0046");
		},
	);

	it("shows readiness instead of the dispatch column for accepted Work", () => {
		const html = renderToStaticMarkup(
			<AllWorkTable
				items={[
					item("approval", {
						dispatchState: "ready",
						executorType: "external_agent",
						executorId: "codex",
						readiness: {
							state: "approval_blocked",
							ready: false,
							reason: "Missing approval risk:high",
						},
					}),
					item("runnable", {
						dispatchState: "ready",
						executorType: "external_agent",
						executorId: "codex",
						readiness: { state: "ready", ready: true, reason: null },
					}),
				]}
				projectNames={new Map()}
			/>,
		);
		expect(html).toContain("Waiting for approval");
		expect(html).toContain("Needs · Missing approval risk:high");
		expect(html).toContain("Ready to start");
		expect(html).not.toContain("Pick up work");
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

	it("searches titles from two characters and filters by priority and owner on the server", () => {
		expect(allWorkQuery({ q: "a" })).toEqual({
			excludeDisposition: "proposed",
		});
		expect(
			allWorkQuery({ q: " ship ", priority: "urgent", owner: "tedi-1" }),
		).toEqual({
			excludeDisposition: "proposed",
			titleContains: "ship",
			priority: "urgent",
			accountableOwnerId: "tedi-1",
		});
		expect(workHomeSearch({ q: "ship", priority: "high", owner: "x" })).toEqual(
			{ q: "ship", priority: "high", owner: "x" },
		);
		expect(workHomeSearch({ q: "  ", priority: "bogus" })).toEqual({});
	});

	it("links to proposed work with how many proposals wait there", () => {
		const triage = {
			pagination: { total: 3 },
			queues: [{ count: 3 }, { count: 4 }],
		};
		expect(triageCount(triage, undefined)).toBe(7);
		expect(triageCount(triage, "project-pine")).toBe(3);
		expect(triageCount(undefined, undefined)).toBe(0);
		const link = renderToStaticMarkup(<TriageLink count={7} />);
		expect(link).toContain('href="/work?tab=needs-you&amp;type=proposed"');
		expect(link).toContain(">7 proposed tasks wait for a decision</a>");
		expect(
			renderToStaticMarkup(<TriageLink count={3} project="project-pine" />),
		).toContain(
			'href="/work?tab=needs-you&amp;type=proposed&amp;project=project-pine"',
		);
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
			'dateTime="2026-11-20"',
			"Cancelled",
			"No project",
			"Not set",
			"No one assigned",
			"No due date",
			"No parent item",
			'href="/work/items/cedar"',
			"target",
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

	it("reveals the full label in a tooltip on keyboard focus only when a Project or Epic link is truncated", async () => {
		const previousAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(
			globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
		).IS_REACT_ACT_ENVIRONMENT = true;
		const longProject =
			"Enterprise Platform Reliability and Cross-Region Observability Modernization";
		const longEpic =
			"Coordinate cross-region failover drills and latency budgets across core services";
		const shortProject = "Triage";
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		try {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<AllWorkTable
							items={[
								item("epic-parent", {
									title: longEpic,
									projectId: "project-short",
								}),
								item("child-row", {
									title: "Review regional failover readiness",
									projectId: "project-long",
									parentWorkItemId: "epic-parent",
								}),
							]}
							projectNames={
								new Map([
									["project-long", longProject],
									["project-short", shortProject],
								])
							}
						/>
					</TooltipProvider>,
				),
			);

			const longProjectLink = host.querySelector<HTMLAnchorElement>(
				'tbody tr td:nth-child(4) a[href="/work/projects/project-long"]',
			)!;
			const longEpicLink = host.querySelector<HTMLAnchorElement>(
				'tbody tr td:nth-child(4) a[href="/work/items/epic-parent"]',
			)!;
			const shortProjectLink = host.querySelector<HTMLAnchorElement>(
				'tbody tr td:nth-child(4) a[href="/work/projects/project-short"]',
			)!;

			Object.defineProperty(longProjectLink, "clientWidth", { value: 106 });
			Object.defineProperty(longProjectLink, "scrollWidth", { value: 387 });
			Object.defineProperty(longEpicLink, "clientWidth", { value: 106 });
			Object.defineProperty(longEpicLink, "scrollWidth", { value: 410 });
			Object.defineProperty(shortProjectLink, "clientWidth", { value: 106 });
			Object.defineProperty(shortProjectLink, "scrollWidth", { value: 64 });

			expect(longProjectLink.getAttribute("role")).toBeNull();
			expect(longProjectLink.textContent).toBe(longProject);

			await act(async () => {
				longProjectLink.focus();
			});
			expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
				longProject,
			);

			await act(async () => {
				longEpicLink.focus();
			});
			expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
				longEpic,
			);

			await act(async () => {
				shortProjectLink.focus();
				// Base UI's useFocus defers blur dismissal by a 0ms timeout so it can
				// distinguish window blur from in-page focus moves; because the short
				// link does not open a sibling tooltip, wait for that timer to flush.
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(document.querySelector('[role="tooltip"]')).toBeNull();
		} finally {
			await act(async () => root.unmount());
			host.remove();
			(
				globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
			).IS_REACT_ACT_ENVIRONMENT = previousAct;
		}
	});
});

describe("All work list keyboard", () => {
	async function mount() {
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => {
			root.render(
				<TooltipProvider>
					<input data-testid="field" />
					<AllWorkTable
						items={[item("one"), item("two")]}
						projectNames={new Map()}
					/>
				</TooltipProvider>,
			);
		});
		const press = (key: string, target: EventTarget = document.body) =>
			act(async () => {
				target.dispatchEvent(
					new KeyboardEvent("keydown", { key, bubbles: true, composed: true }),
				);
			});
		const active = () =>
			[...host.querySelectorAll("[data-active]")].map((row) =>
				row.querySelector("a")?.getAttribute("href"),
			);
		return { host, root, press, active };
	}

	it("moves the highlight with j and k and opens the row with Enter", async () => {
		const { host, root, press, active } = await mount();
		expect(active()).toEqual([]);
		await press("j");
		expect(active()).toEqual(["/work/items/one"]);
		await press("ArrowDown");
		expect(active()).toEqual(["/work/items/two"]);
		await press("k");
		expect(active()).toEqual(["/work/items/one"]);
		const clicked: string[] = [];
		host.addEventListener("click", (e) => {
			e.preventDefault();
			clicked.push((e.target as HTMLAnchorElement).getAttribute("href") ?? "");
		});
		await press("Enter");
		expect(clicked).toEqual(["/work/items/one"]);
		await act(async () => root.unmount());
		host.remove();
	});

	it("ignores keys typed in an input", async () => {
		const { host, root, press, active } = await mount();
		await press("j", host.querySelector("input") as HTMLInputElement);
		expect(active()).toEqual([]);
		await act(async () => root.unmount());
		host.remove();
	});
});
