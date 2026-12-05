import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { WorkItemCommentComposer } from "./work-item-comment-composer";

const itemId = "5e313537-f308-4839-8699-6cf78d255619";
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
						id: "dispatch",
						name: "Harbor Dispatch",
						displayName: "Harbor Dispatch \u00a0",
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
						displayName: " \t",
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

it.each([
	{
		label: "Harbor Ops",
		tediId: "tedi-1",
		before: "👋 Hi ",
		after: " and @Scout, can you review?",
	},
	{
		label: "Harbor Dispatch \u00a0",
		tediId: "dispatch",
		before: "👋 Hi @Scout and ",
		after: "",
	},
])("submits picked $tediId alongside a typed mention", async (testCase) => {
	const { label, tediId, before, after } = testCase;
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemCommentComposer itemId={itemId} />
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
		const names = options.map(
			(option) => option.firstElementChild?.firstElementChild?.textContent,
		);
		expect(names).toEqual([
			"Harbor Ops",
			"Harbor Sales",
			"Harbor Dispatch \u00a0",
			"Harbor Mine",
			"Harbor Quinn",
		]);
		await act(async () => {
			options[names.indexOf(label)]!.dispatchEvent(
				new MouseEvent("click", { bubbles: true }),
			);
		});
		expect(textarea.value).toBe(`Hi @${label} `);
		await act(async () => {
			setter.call(textarea, `  ${before}@${label} `);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => {
			setter.call(textarea, `  ${before}@${label}${after}  `);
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
		expect(add).toHaveBeenCalledTimes(1);
		const [input] = workItemsContract.addComment["~orpc"].inputSchemas!;
		expect(await input!["~standard"].validate(add.mock.calls[0]![0])).toEqual({
			value: {
				id: itemId,
				body: `${before}@${label.trimEnd()}${after}`,
				pickedMentions: [
					{
						start: before.length,
						end: before.length + 1 + label.trimEnd().length,
						tediId,
					},
				],
			},
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
