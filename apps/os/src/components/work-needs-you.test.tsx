import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { workHomeSearch } from "@/lib/work-home-search";
import { WorkNeedsYou } from "./work-needs-you";

vi.mock("./work-approvals", () => ({
	WorkApprovalsPage: ({ view }: { view?: string }) => (
		<div data-testid="approvals-page">{view}</div>
	),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("links the Work held by each question and sorts by the number of items", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const rows = [
		{
			key: "newer",
			type: "questions" as const,
			title: "Newer question",
			detail: null,
			at: "2026-12-13T12:00:00Z",
			href: "/work/interactions/newer",
			blockedWorkItems: [{ id: "first", title: "First Work" }],
		},
		{
			key: "older",
			type: "questions" as const,
			title: "Older question",
			detail: null,
			at: "2026-12-12T12:00:00Z",
			href: "/work/interactions/older",
			blockedWorkItems: [
				{ id: "second", title: "Second Work" },
				{ id: "third", title: "Third Work" },
			],
		},
	];
	try {
		await act(async () => {
			root.render(
				<WorkNeedsYou
					search={{ tab: "needs-you" }}
					navigate={() => {}}
					list={{
						rows,
						counts: { decisions: 0, approvals: 0, questions: 2, proposed: 0 },
						total: 2,
						scoped: false,
						more: false,
						ready: true,
						failed: false,
						retry: () => {},
					}}
				/>,
			);
		});
		const renderedRows = () => Array.from(host.querySelectorAll("tbody tr"));
		expect(renderedRows()[0]?.textContent).toContain("Newer question");
		const sort = host.querySelector<HTMLElement>('[aria-label="Sort"]')!;
		await act(async () => sort.click());
		const option = Array.from(
			document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		).find((element) => element.textContent === "Most Work blocked")!;
		await act(async () => option.click());
		const first = renderedRows()[0];
		expect(first?.textContent).toContain("Older question");
		expect(first?.textContent).toContain("Blocks 2 Work Items");
		expect(
			Array.from(first!.querySelectorAll('a[href^="/work/items/"]'), (link) =>
				link.getAttribute("href"),
			),
		).toEqual(["/work/items/second", "/work/items/third"]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});

it("picks the Approvals part from the toolbar and keeps it in the Work URL", async () => {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const navigate = vi.fn();
	const list = {
		rows: [],
		counts: { decisions: 0, approvals: 3, questions: 0, proposed: 0 },
		total: 3,
		scoped: false,
		more: false,
		ready: true,
		failed: false,
		retry: () => {},
	};
	try {
		await act(async () => {
			root.render(
				<WorkNeedsYou
					search={workHomeSearch({ tab: "needs-you", type: "approvals" })}
					navigate={navigate}
					list={list}
				/>,
			);
		});
		expect(host.querySelector('[role="tablist"]')).toBeNull();
		const picker = host.querySelector<HTMLElement>(
			'[aria-label="Approvals view"]',
		)!;
		expect(picker.textContent).toContain("Waiting 3");
		await act(async () => picker.click());
		const option = Array.from(
			document.body.querySelectorAll<HTMLElement>('[role="option"]'),
		).find((element) => element.textContent === "History")!;
		await act(async () => option.click());
		expect(navigate).toHaveBeenCalledWith({
			tab: "needs-you",
			type: "approvals",
			approvals: "history",
		});
		const reloaded = workHomeSearch({
			tab: "needs-you",
			type: "approvals",
			approvals: "history",
		});
		expect(reloaded.approvals).toBe("history");
		expect(workHomeSearch({ approvals: "bogus" }).approvals).toBeUndefined();
		await act(async () => {
			root.render(
				<WorkNeedsYou search={reloaded} navigate={navigate} list={list} />,
			);
		});
		await vi.waitFor(() =>
			expect(
				host.querySelector('[data-testid="approvals-page"]')?.textContent,
			).toBe("history"),
		);
		expect(
			host.querySelector<HTMLElement>('[aria-label="Approvals view"]')!
				.textContent,
		).toContain("History");
	} finally {
		await act(async () => root.unmount());
		host.remove();
	}
});
