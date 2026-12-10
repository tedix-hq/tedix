import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
	list: vi.fn(),
	listFolders: vi.fn(),
	setFolder: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: {
				list: api.list,
				listFolders: api.listFolders, setFolder: api.setFolder },
		},
	},
}));
import { MoveToFolderDialog } from "./output-folder-dialog";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OUTPUT_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.clearAllMocks();
});

describe("MoveToFolderDialog", () => {
	it("lists existing folders and moves the file into the chosen one", async () => {
		api.listFolders.mockResolvedValue({ items: ["Reports/2026"] });
		api.setFolder.mockResolvedValue({});
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
			client.clear();
		});
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MoveToFolderDialog
						workspaceId={WORKSPACE_ID}
						files={[{ outputId: OUTPUT_ID, title: "Plan" }]}
						folders={["Drafts"]}
						onClose={vi.fn()}
					/>
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const dialog = document.body;
		expect(dialog.textContent).toContain("Drafts");
		const radio = dialog
			.querySelector('input[type="radio"][value="Reports/2026"]')
			?.previousElementSibling as HTMLElement | null;
		expect(radio).toBeDefined();
		await act(async () => radio?.click());

		const move = [...dialog.querySelectorAll("button")].find(
			(b) => b.textContent === "Move",
		);
		expect(move?.hasAttribute("disabled")).toBe(false);
		await act(async () => move?.click());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		await vi.waitFor(() => expect(api.setFolder).toHaveBeenCalled());
		expect(api.setFolder).toHaveBeenCalledWith({
			outputId: OUTPUT_ID,
			folderPath: "Reports/2026",
		});
	});
});
