import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { useChatActions } from "./chat-actions";

const deleteSideChats = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/components/use-side-chats-to-delete", () => ({
	useSideChatsToDelete: () => ({
		// "side" is a side chat of "parent", so it goes with it.
		ids: new Set(["side"]),
		note: "",
		checking: false,
		error: null,
		deleteSideChats,
	}),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("deletes the selected chats, but never one whose reply is running", async () => {
	const run = vi.fn(async () => {});
	const onDone = vi.fn();
	const chat = (id: string, running = false) => ({
		id,
		fullId: id,
		title: id,
		archived: false,
		running,
	});
	function Menu() {
		const { actions, dialogs } = useChatActions({
			run,
			onDone,
		});
		const menu = actions([chat("parent"), chat("busy", true), chat("side")]);
		return (
			<>
				<button
					type="button"
					onClick={menu.find((action) => action.destructive)!.onSelect}
				>
					Open
				</button>
				{dialogs}
			</>
		);
	}
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	act(() =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<Menu />
			</QueryClientProvider>,
		),
	);
	await act(async () => host.querySelector("button")!.click());
	const preview = document.querySelector('[role="alertdialog"]')?.textContent;
	expect(preview).toContain("parent");
	expect(preview).toContain("side");
	expect(preview).not.toContain("busy");
	const confirm = [...document.querySelectorAll("button")].find(
		(button) => button.textContent === "Delete",
	)!;
	await act(async () => confirm.click());
	expect(run.mock.calls).toEqual([["parent", { type: "delete" }]]);
	expect(deleteSideChats.mock.calls).toEqual([["parent"]]);
	expect(onDone).toHaveBeenCalledWith(["parent", "side"], {
		type: "delete",
	});
	act(() => root.unmount());
	host.remove();
});
