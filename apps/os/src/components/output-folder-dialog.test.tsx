import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	MoveToFolderDialog,
	normalizeFolderInput,
	reportFolderMove,
} from "./output-folder-dialog";
import { useWorkspaceOutputsListActions } from "./workspace-outputs-list-actions";
import { canvasOutputsQueryOptions } from "@/lib/query-options/workspaces";
import type { WorkspaceOutputsPanelItem } from "./workspace-outputs-model";
import { WorkspaceFolderRow } from "./workspace-folder-menu";

const outputs = vi.hoisted(() => ({
	archive: vi.fn(),
	restore: vi.fn(),
	list: vi.fn(),
	listFolders: vi.fn(),
	setFolder: vi.fn(),
}));
const folderToast = vi.hoisted(() => ({
	dismiss: vi.fn(),
	error: vi.fn(
		(_title: string, _options?: { actions?: { onClick: () => void }[] }) =>
			"folder-archive",
	),
	message: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { outputs, gadgets: {}, resources: {} } },
}));
vi.mock("@/components/kumo/toast", async (importOriginal) => {
	const original =
		await importOriginal<typeof import("@/components/kumo/toast")>();
	return { ...original, toast: { ...original.toast, ...folderToast } };
});

it("drops a trailing slash when a folder path is cut at the length limit", () => {
	const parent = "a".repeat(199);
	expect(normalizeFolderInput(`${parent}/child`)).toBe(parent);
});

it("offers both folder choices and undoes only the files archived", async () => {
	const workspaceId = "workspace-1";
	const path = "Reports";
	outputs.listFolders.mockResolvedValue({ items: [], fileCount: 3 });
	outputs.archive.mockResolvedValue({
		applied: ["parent", "child"].map((id) => ({
			output: { id, workspaceId, title: id },
		})),
		refused: [
			{ outputId: "shared", message: "The file has an active share link." },
		],
	});
	outputs.restore.mockResolvedValue({
		applied: ["parent", "child"].map((id) => ({ output: { id } })),
		refused: [],
	});
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<WorkspaceFolderRow
						workspaceId={workspaceId}
						path={path}
						count={2}
						depth={0}
						open
						onOpenChange={() => {}}
					>
						<span>Files</span>
					</WorkspaceFolderRow>
				</QueryClientProvider>,
			);
		});
		await act(async () =>
			container
				.querySelector<HTMLButtonElement>(
					'[aria-label="Actions for folder Reports"]',
				)!
				.click(),
		);
		await act(async () =>
			[...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
				.find((item) => item.textContent?.includes("Delete folder"))!
				.click(),
		);
		const button = (text: string) =>
			[
				...document.querySelectorAll<HTMLButtonElement>(
					'[role="alertdialog"] button',
				),
			].find((el) => el.textContent === text);
		expect(button("Remove the folder, keep the files")).toBeDefined();
		const label = "Archive the folder and its 3 files";
		await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
		await act(async () => button(label)!.click());
		expect(outputs.archive).toHaveBeenCalledExactlyOnceWith({
			folder: { workspaceId, path, expectedCount: 3 },
		});
		await vi.waitFor(() =>
			expect(folderToast.error).toHaveBeenCalledWith(
				"Archived 2 of 3 items",
				expect.objectContaining({
					description: expect.stringContaining("1 file stayed in the folder"),
				}),
			),
		);
		await act(async () =>
			folderToast.error.mock.lastCall![1]!.actions![0]!.onClick(),
		);
		expect(outputs.restore).toHaveBeenCalledExactlyOnceWith({
			outputIds: ["parent", "child"],
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it("lists the files of a workspace that has more than one page", async () => {
	const rows = Array.from({ length: 230 }, (_, id) => ({ id: `file-${id}` }));
	outputs.list.mockImplementation(async ({ limit, offset = 0 }) => {
		const more = offset + limit < rows.length;
		return {
			items: rows.slice(offset, offset + limit),
			truncated: more,
			nextOffset: more ? offset + limit : null,
		};
	});
	const files = await new QueryClient().fetchQuery(
		canvasOutputsQueryOptions("workspace-1"),
	);
	expect(files.items).toHaveLength(230);
	expect(files.truncated).toBe(false);
});

it("undoes a move by putting each file back in its own folder", async () => {
	outputs.setFolder.mockReset().mockResolvedValue({ output: { id: "any" } });
	folderToast.message.mockClear();
	const client = new QueryClient();
	reportFolderMove(client, {
		path: "Reports",
		moved: [
			{ outputId: "first", title: "First", folderPath: null },
			{ outputId: "second", title: "Second", folderPath: "Old" },
		],
		total: 2,
	});
	expect(folderToast.message.mock.lastCall![0]).toBe(
		"Moved 2 files to “Reports”",
	);
	folderToast.message.mock.lastCall![1].actions[0].onClick();
	await vi.waitFor(() =>
		expect(folderToast.message).toHaveBeenLastCalledWith("Moved 2 files back"),
	);
	expect(outputs.setFolder.mock.calls).toEqual([
		[{ outputId: "first", folderPath: null }],
		[{ outputId: "second", folderPath: "Old" }],
	]);
	client.clear();
});

it("shows the refusal in the open dialog when every file is refused", async () => {
	const reason = "These files cannot be moved to this folder.";
	outputs.listFolders.mockResolvedValue({ items: [] });
	outputs.setFolder.mockReset().mockResolvedValue({
		applied: [],
		refused: ["first", "second"].map((outputId) => ({
			outputId,
			code: "CONFLICT",
			message: reason,
		})),
	});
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
							{ outputId: "first", title: "First", folderPath: null },
							{ outputId: "second", title: "Second", folderPath: "Old" },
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
				expect(outputs.setFolder).toHaveBeenCalledExactlyOnceWith({
					outputIds: ["first", "second"],
					folderPath: "Reports",
				}),
			);
		});
		await vi.waitFor(() =>
			expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
				`“First”: ${reason}\n“Second”: ${reason}`,
			),
		);
		expect(onClose).not.toHaveBeenCalled();
		expect(onMoved).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});

it.each([false, true])(
	"starts a new folder from Files with preselection %s",
	async (preselected) => {
		const upload: WorkspaceOutputsPanelItem = {
			doc: { type: "output", id: "upload" },
			key: "output:upload",
			outputId: "upload",
			title: "Receipt.pdf",
			kind: "pdf",
			kindLabel: "PDF",
			updatedAt: "",
		};
		const items = [
			upload,
			...Array.from({ length: 4 }, (_, i) => ({
				...upload,
				outputId: String(i),
				title: "Notes " + i,
			})),
		];
		outputs.setFolder.mockReset().mockResolvedValue({});
		const client = new QueryClient();
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

		function Files({
			request,
			selected,
		}: {
			request: number;
			selected: boolean;
		}) {
			return useWorkspaceOutputsListActions({
				workspaceId: "workspace-1",
				items,
				selectedItems: selected ? [upload] : [],
				folders: [],
				newFolderRequest: request,
				removeFromSelection: () => {},
			}).dialogs;
		}
		const render = (request: number, selected = false) =>
			act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<Files request={request} selected={selected} />
					</QueryClientProvider>,
				);
			});

		try {
			await render(0);
			await render(1, preselected);
			const dialog = document.querySelector('[role="dialog"]')!;
			const name = dialog.querySelector<HTMLInputElement>(
				'input[placeholder="Use / to create subfolders"]',
			)!;
			const actionLabel = !preselected ? "Create folder" : "Move";
			const create = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === actionLabel,
			)!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)!.set!.call(name, "Receipts");
				name.dispatchEvent(new Event("input", { bubbles: true }));
			});
			if (!preselected) {
				expect(create.disabled).toBe(true);
				await act(async () =>
					dialog
						.querySelector<HTMLElement>('[aria-label="Receipt.pdf"]')!
						.closest("label")!
						.click(),
				);
				const search = dialog.querySelector<HTMLInputElement>(
					'input[type="search"]',
				)!;
				await act(async () => {
					Object.getOwnPropertyDescriptor(
						HTMLInputElement.prototype,
						"value",
					)!.set!.call(search, "NOTES");
					search.dispatchEvent(new Event("input", { bubbles: true }));
				});
				expect(dialog.textContent).not.toContain("Receipt.pdf");
				expect(dialog.textContent).toContain("1 selected");
			}
			expect(create.disabled).toBe(false);
			await act(async () => {
				create.click();
				await vi.waitFor(() =>
					expect(outputs.setFolder).toHaveBeenCalledExactlyOnceWith({
						outputId: "upload",
						folderPath: "Receipts",
					}),
				);
			});
			await vi.waitFor(() =>
				expect(document.querySelector('[role="dialog"]')).toBeNull(),
			);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		}
	},
);
