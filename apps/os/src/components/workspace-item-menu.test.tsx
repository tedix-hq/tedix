import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	type WorkspaceMenuItem,
	WorkspaceItemRenameInput,
} from "./workspace-item-menu";

const rename = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			outputs: { list: vi.fn(), rename },
			gadgets: { list: vi.fn() },
			resources: { list: vi.fn() },
		},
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
