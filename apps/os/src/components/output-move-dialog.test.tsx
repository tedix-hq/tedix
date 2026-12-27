import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MoveOutputDialog } from "./output-move-dialog";

const listWorkspaces = vi.hoisted(() => vi.fn());

vi.mock("@/lib/query-options/workspaces", () => ({
	activeWorkspacesQueryOptions: () => ({
		queryKey: ["test-active-workspaces"],
		queryFn: listWorkspaces,
	}),
}));

it("retries the workspace list after a load error", async () => {
	listWorkspaces
		.mockRejectedValueOnce(new Error("Workspace list failed"))
		.mockResolvedValueOnce({ items: [{ id: "target", name: "Team files" }] });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MoveOutputDialog
						files={[{ outputId: "file", title: "Notes" }]}
						workspaceId="source"
						onClose={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		const retry = await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Workspace list failed");
			const button = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(button).toBeDefined();
			return button!;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Team files");
		});
		expect(listWorkspaces).toHaveBeenCalledTimes(2);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
