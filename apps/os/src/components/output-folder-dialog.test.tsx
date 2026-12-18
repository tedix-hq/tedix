import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	MoveToFolderDialog,
	normalizeFolderInput,
} from "./output-folder-dialog";

const outputs = vi.hoisted(() => ({
	list: vi.fn(),
	listFolders: vi.fn(),
	setFolder: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { osWorkspaces: { outputs } } }));

it("drops a trailing slash when a folder path is cut at the length limit", () => {
	const parent = "a".repeat(199);
	expect(normalizeFolderInput(`${parent}/child`)).toBe(parent);
});

it("shows the refusal in the open dialog when every file is refused", async () => {
	const reason = "These files cannot be moved to this folder.";
	outputs.listFolders.mockResolvedValue({ items: [] });
	outputs.setFolder.mockRejectedValue(new Error(reason));
	const onClose = vi.fn();
	const onMoved = vi.fn();
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MoveToFolderDialog
						workspaceId="workspace-1"
						files={[
							{ outputId: "first", title: "First" },
							{ outputId: "second", title: "Second" },
						]}
						folders={["Reports"]}
						initialTarget="Reports"
						onClose={onClose}
						onMoved={onMoved}
					/>
				</QueryClientProvider>,
			);
		});
		const dialog = document.querySelector('[role="dialog"]')!;
		const move = [...dialog.querySelectorAll("button")].find(
			(button) => button.textContent === "Move",
		)!;
		await act(async () => {
			move.click();
			await vi.waitFor(() =>
				expect(outputs.setFolder).toHaveBeenCalledTimes(2),
			);
		});
		await vi.waitFor(() =>
			expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(reason),
		);
		expect(onClose).not.toHaveBeenCalled();
		expect(onMoved).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
