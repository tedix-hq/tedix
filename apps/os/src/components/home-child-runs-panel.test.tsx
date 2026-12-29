import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { HomeChildRunsPanel } from "./home-child-runs-panel";

const stopRun = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@/lib/api", () => ({ osApi: { cognitiveRuntime: { stopRun } } }));

it("confirms and stops only the selected delegated run", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const tree = {
		organizationId: "org",
		conversationId: "chat",
		nodes: ["first", "second", "done"].map((id) => ({
			id,
			conversationId: "chat",
			homeRunId: "parent",
			parentRunId: "parent",
			childRunId: id,
			delegatedTediId: "agent-" + id,
			label: id,
			depth: 1,
			children: [],
			updatedAt: null,
			active: id !== "done",
			status: id === "done" ? ("completed" as const) : ("running" as const),
		})),
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<HomeChildRunsPanel tree={tree} tediNames={{}} onRetry={vi.fn()} />
				</QueryClientProvider>,
			),
		);
		const buttons = host.querySelectorAll("button");
		expect(buttons).toHaveLength(2);
		await act(async () => buttons[1]!.click());
		expect(stopRun).not.toHaveBeenCalled();
		const confirm = Array.from(
			document.querySelectorAll<HTMLButtonElement>(
				'[role="alertdialog"] button',
			),
		).find((b) => b.textContent === "Stop task");
		await act(async () => confirm!.click());
		expect(stopRun).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ tediId: "agent-second", runId: "second" }),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
