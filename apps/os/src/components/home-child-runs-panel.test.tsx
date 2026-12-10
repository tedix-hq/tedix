import type {
	HomeChildRunRecovery,
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-runtime";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	HomeChildRunsPanel,
	childRunsActive,
	delegatedChildRuns,
} from "./home-child-runs-panel";

function node(over: Partial<HomeChildRunTreeNode> = {}): HomeChildRunTreeNode {
	return {
		id: "child:t1:r1",
		homeRunId: "h1",
		conversationId: "c1",
		delegatedTediId: "t1",
		childRunId: "r1",
		parentRunId: null,
		label: "Tedi",
		status: "running",
		active: true,
		depth: 0,
		updatedAt: null,
		children: [],
		...over,
	};
}
const tree = (...nodes: HomeChildRunTreeNode[]): HomeChildRunTree => ({
	organizationId: "o",
	conversationId: "c1",
	nodes,
});
const recovery = (
	over: Partial<HomeChildRunRecovery> = {},
): HomeChildRunRecovery => ({
	workItemId: "w1",
	retryCount: 1,
	retryCeiling: 3,
	canRetry: true,
	blockedReason: null,
	failureReason: "dispatch_timeout",
	...over,
});
const html = (t: HomeChildRunTree | undefined) =>
	renderToStaticMarkup(
		<HomeChildRunsPanel
			tree={t}
			tediNames={{ t1: "Researcher" }}
			onRetry={() => {}}
		/>,
	);

describe("HomeChildRunsPanel", () => {
	it("renders nothing without delegations", () => {
		expect(html(undefined)).toBe("");
		expect(html(tree(node({ delegatedTediId: null, childRunId: null })))).toBe(
			"",
		);
	});

	it("lists each run with its tedi and state, including plan branches", () => {
		const plan = node({
			id: "home:h1",
			delegatedTediId: null,
			childRunId: null,
			children: [
				node({ id: "a", status: "completed", active: false }),
				node({ id: "b", status: "queued", delegatedTediId: "t2" }),
			],
		});
		const out = html(tree(plan));
		expect(out).toContain("Researcher");
		expect(out).toContain("Done");
		expect(out).toContain("Queued");
		expect(delegatedChildRuns(tree(plan))).toHaveLength(2);
		expect(childRunsActive(tree(plan))).toBe(true);
		expect(
			childRunsActive(tree(node({ status: "completed", active: false }))),
		).toBe(false);
	});

	it("shows Retry only when allowed and calls it with the Work Item", () => {
		const failed = node({
			status: "failed",
			active: false,
			recovery: recovery(),
		});
		const onRetry = vi.fn();
		const host = document.createElement("div");
		const root = createRoot(host);
		act(() =>
			root.render(
				<HomeChildRunsPanel
					tree={tree(failed)}
					tediNames={{}}
					onRetry={onRetry}
				/>,
			),
		);
		const button = host.querySelector("button");
		expect(button?.textContent).toContain("Retry");
		act(() => button?.click());
		expect(onRetry).toHaveBeenCalledWith("w1");
		act(() => root.unmount());
	});

	it("replaces Retry with the reason at the cap or without access", () => {
		const capped = html(
			tree(
				node({
					status: "failed",
					active: false,
					recovery: recovery({
						retryCount: 3,
						canRetry: false,
						blockedReason: "Repeated tries did not finish this task.",
					}),
				}),
			),
		);
		expect(capped).not.toContain("<button");
		expect(capped).toContain("Repeated tries did not finish this task.");
		// A failed run with no recovery record (not a Work-backed delegation) has no button.
		expect(html(tree(node({ status: "failed", active: false })))).not.toContain(
			"<button",
		);
	});
});
