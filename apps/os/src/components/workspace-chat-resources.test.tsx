import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkspaceChatResources } from "./workspace-chat-resources";

const listFiles = vi.hoisted(() => vi.fn());
const queryKey = ["test-chat-files"];

vi.mock("@/lib/query-options/workspaces", () => ({
	canvasOutputsQueryOptions: () => ({
		queryKey,
		queryFn: listFiles,
	}),
}));

it("retries a failed file refresh and shows the empty state for archived files", async () => {
	const retryRead = Promise.withResolvers<{
		items: { id: string; title: string; status: string }[];
	}>();
	listFiles
		.mockRejectedValueOnce(new Error("File list failed"))
		.mockReturnValueOnce(retryRead.promise);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	client.setQueryData(queryKey, {
		items: [{ id: "file", title: "Team notes", status: "active" }],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceChatResources
						workspaceId="workspace"
						selectedIds={[]}
						onBrowseResources={vi.fn()}
						onSelect={vi.fn()}
						onUploadFiles={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			host
				.querySelector<HTMLButtonElement>('[aria-label="Add files"]')
				?.click();
		});
		const retry = await vi.waitFor(() => {
			expect(document.body.textContent).toContain("Files could not be loaded.");
			const button = [...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Retry",
			);
			expect(button?.disabled).toBe(false);
			return button!;
		});
		await act(async () => retry.click());
		await vi.waitFor(() => expect(retry.disabled).toBe(true));
		expect(listFiles).toHaveBeenCalledTimes(2);
		await act(async () => {
			retryRead.resolve({
				items: [{ id: "file", title: "Team notes", status: "archived" }],
			});
		});
		await vi.waitFor(() => {
			expect(document.body.textContent).toContain("No files to select.");
			expect(document.body.textContent).not.toContain("Team notes");
			expect(retry.isConnected).toBe(false);
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
