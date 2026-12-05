import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { WorkItemCommentComposer } from "./work-item-comment-composer";

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osApi: {
		workItems: { addComment: add },
		userSettings: {
			getContext: vi.fn().mockResolvedValue({ organization: { id: "harbor" } }),
		},
		members: {
			listMembers: vi.fn().mockResolvedValue({
				data: [
					{ descopeUserId: "person", name: "Harbor Quinn", status: "active" },
				],
			}),
		},
		osWorkspaces: {
			workspaces: {
				personal: vi
					.fn()
					.mockResolvedValue({ workspace: { ownerUserId: "owner" } }),
			},
		},
		tedis: {
			list: vi.fn().mockResolvedValue({
				data: [
					{
						id: "tedi-1",
						name: "Harbor Ops",
						status: "active",
						scope: "organization",
					},
					{
						id: "tedi-2",
						name: "Harbor Sales",
						status: "active",
						scope: "organization",
					},
					{
						id: "private",
						name: "Harbor Private",
						status: "active",
						scope: "personal",
						ownerUserId: "someone-else",
					},
					{
						id: "mine",
						name: "Harbor Mine",
						status: "active",
						scope: "personal",
						ownerUserId: "owner",
					},
				],
			}),
		},
	},
}));
afterEach(() => add.mockReset());

it("posts one comment, preserves a denied draft and clears it only after success", async () => {
	const client = new QueryClient({
		defaultOptions: { mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemCommentComposer itemId="task" />
				</QueryClientProvider>,
			),
		);
		const textarea = host.querySelector("textarea")!;
		const setter = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!;
		await act(async () => {
			setter.call(textarea, "Delegated to Codex yesterday.");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		add.mockRejectedValueOnce(new Error("Access denied"));
		await act(async () => {
			host
				.querySelector("form")!
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(add).toHaveBeenCalledExactlyOnceWith({
			id: "task",
			body: "Delegated to Codex yesterday.",
		});
		expect(textarea.value).toBe("Delegated to Codex yesterday.");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Access denied",
		);
		add.mockResolvedValueOnce({ id: "comment" });
		await act(async () => {
			host
				.querySelector("form")!
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(add).toHaveBeenCalledTimes(2);
		expect(textarea.value).toBe("");
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("opens the people and eligible-tedi picker at @ and submits mixed mentions", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemCommentComposer itemId="task" />
				</QueryClientProvider>,
			),
		);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		const textarea = host.querySelector("textarea")!;
		const setter = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!;
		await act(async () => {
			textarea.focus();
			setter.call(textarea, "Hi @");
			textarea.setSelectionRange(4, 4);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		const options = [...document.querySelectorAll('[role="option"]')];
		expect(
			options.map(
				(option) => option.firstElementChild?.firstElementChild?.textContent,
			),
		).toEqual(["Harbor Ops", "Harbor Sales", "Harbor Mine", "Harbor Quinn"]);
		await act(async () => {
			options[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
		});
		expect(textarea.value).toBe("Hi @Harbor Ops ");
		await act(async () => {
			setter.call(textarea, "  👋 Hi @Harbor Ops ");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			setter.call(
				textarea,
				"  👋 Hi @Harbor Ops and @Scout, can you review?  ",
			);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			add.mockRejectedValueOnce(new Error("Access denied"));
			host
				.querySelector("form")!
				.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
		});
		expect(add).toHaveBeenCalledExactlyOnceWith({
			id: "task",
			body: "👋 Hi @Harbor Ops and @Scout, can you review?",
			pickedMentions: [{ start: 6, end: 17, tediId: "tedi-1" }],
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
