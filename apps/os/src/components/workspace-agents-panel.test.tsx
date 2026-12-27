import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceAgentsPanel } from "./workspace-agents-panel";

const reads = vi.hoisted(() => ({ runs: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			schedules: {
				list: async () => ({
					items: [
						{ skillId: "digest", name: "Daily digest" },
						{ skillId: "triage", name: "Inbox triage" },
					],
				}),
			},
			resources: { list: async () => ({ items: [] }) },
			workspaces: { get: vi.fn() },
		},
		osCollaborators: { list: async () => ({ collaborators: [] }) },
		skills: {
			get: async () => ({ entry: { tediId: null } }),
			runWorkflowHistory: ({ skillId }: { skillId: string }) =>
				reads.runs(skillId),
		},
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("retries only the failed skill run read and updates the agent counts", async () => {
	reads.runs.mockImplementation(async (skillId: string) => {
		if (skillId === "digest") throw new Error("Runs unavailable");
		return { runs: [] };
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const counts = () =>
		container.querySelector(
			'[data-workspace-agent="skill:digest"] [data-agent-counts]',
		)?.textContent;

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceAgentsPanel
						workspaceId="workspace"
						conversations={[]}
						onOpenConversation={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(counts()).toBe("Its runs could not be loaded"),
		);
		await vi.waitFor(() =>
			expect(container.textContent).toContain("Couldn't load all skill runs"),
		);

		reads.runs.mockClear().mockResolvedValue({
			runs: [
				{
					id: "run",
					trigger: "scheduled",
					status: "running",
					startedAt: new Date().toISOString(),
				},
			],
		});
		const retry = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());

		await vi.waitFor(() => expect(counts()).toBe("1 working · 1 today"));
		expect(reads.runs.mock.calls).toEqual([["digest"]]);
		expect(container.textContent).not.toContain("Couldn't load all skill runs");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
