import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { WorkNeedsYou } from "./work-needs-you";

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
