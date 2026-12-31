import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	useWorkspaceMenuHandle,
	type WorkspaceMenuItem,
	WorkspaceItemMenus,
	WorkspaceItemRenameInput,
	WorkspaceItemRow,
} from "./workspace-item-menu";

const rename = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: { list: vi.fn(), rename },
			gadgets: { list: vi.fn() },
			resources: { list: vi.fn() },
			workspaces: { get: vi.fn() },
			collaboration: { previewBlueprintAppUpdate: vi.fn() },
		},
		workspaceUnread: { resourceNews: vi.fn(), setResourceNews: vi.fn() },
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it.each([
	{ key: "Enter", shouldRename: true },
	{ key: "Escape", shouldRename: false },
])(
	"$key finishes the inline rename before blur",
	async ({ key, shouldRename }) => {
		rename.mockClear();
		const client = new QueryClient();
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const onFinish = vi.fn();
		const item: WorkspaceMenuItem = {
			outputId: "file-1",
			title: "Old title",
			kindLabel: "Document",
		};
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkspaceItemRenameInput
							workspaceId="workspace-1"
							item={item}
							onFinish={onFinish}
						/>
					</QueryClientProvider>,
				);
			});
			const field = container.querySelector("input")!;
			expect(document.activeElement).toBe(field);
			await act(async () => {
				field.value = "  New title  ";
				field.dispatchEvent(
					new KeyboardEvent("keydown", { key, bubbles: true }),
				);
				field.blur();
			});
			expect(onFinish.mock.calls).toEqual([[true]]);
			expect(rename.mock.calls).toEqual(
				shouldRename ? [[{ outputId: "file-1", title: "New title" }]] : [],
			);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		}
	},
);

it("the shared menus act on the row they open on", async () => {
	const client = new QueryClient();
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const onOpen = vi.fn();
	const file = (key: string): WorkspaceMenuItem => ({
		outputId: key,
		title: key,
		kindLabel: "Document",
	});
	function Files() {
		const handle = useWorkspaceMenuHandle();
		return (
			<WorkspaceItemMenus
				handle={handle}
				menuFor={(key) => ({
					workspaceId: "workspace-1",
					item: file(key),
					onOpen: () => onOpen(key),
					onRename: () => {},
				})}
			>
				<ul>
					{["one", "two"].map((key) => (
						<li key={key}>
							<WorkspaceItemRow
								itemKey={key}
								workspaceId="workspace-1"
								item={file(key)}
								handle={handle}
								renaming={false}
								onRenamed={() => {}}
							>
								<span id={key}>{key}</span>
							</WorkspaceItemRow>
						</li>
					))}
				</ul>
			</WorkspaceItemMenus>
		);
	}
	const choose = async (open: () => void) => {
		await act(async () => open());
		await act(async () =>
			document.querySelector<HTMLElement>('[role="menuitem"]')!.click(),
		);
	};
	const more = (key: string) => () =>
		container
			.querySelector<HTMLElement>(`[aria-label="Actions for ${key}"]`)!
			.click();
	const rightClick = (key: string) => () =>
		container
			.querySelector(`#${key}`)!
			.dispatchEvent(
				new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
			);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Files />
				</QueryClientProvider>,
			),
		);
		await choose(more("one"));
		await choose(more("two"));
		await choose(rightClick("one"));
		await choose(rightClick("two"));
		expect(onOpen.mock.calls).toEqual([["one"], ["two"], ["one"], ["two"]]);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		container.remove();
	}
});
