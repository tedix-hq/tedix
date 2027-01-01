import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsOutputCommentThread } from "@tedix/api-contract/schemas/os-output-comments";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { OutputCommentsPanel } from "./output-comments";
import { toast } from "./kumo/toast";
import { WorkItemCommentComposer } from "./work-item-comment-composer";

const { add, addFileComment, shareFile, addCollaborator } = vi.hoisted(() => ({
	add: vi.fn(),
	addFileComment: vi.fn(),
	shareFile: vi.fn(),
	addCollaborator: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osApi: {
		workItems: { addComment: add, getById: vi.fn() },
		userSettings: {
			getContext: vi.fn().mockResolvedValue({ organization: { id: "harbor" } }),
		},
		members: {
			listMembers: vi.fn().mockResolvedValue({
				data: [
					{
						userId: "member-2",
						name: "Ada",
						email: "ada@example.test",
						status: "active",
						kind: "human",
					},
					{
						userId: "member-3",
						name: "Beatrice",
						status: "active",
						kind: "human",
					},
				],
			}),
		},
		osWorkspaces: {
			outputs: {
				addComment: addFileComment,
				listComments: vi
					.fn()
					.mockResolvedValue({ mentionUserIdsWithAccess: ["member-3"] }),
			},
			workspaces: {
				personal: vi
					.fn()
					.mockResolvedValue({ workspace: { ownerUserId: "owner" } }),
			},
		},
		osShares: { shares: { list: vi.fn(), people: { add: shareFile } } },
		osCollaborators: { add: addCollaborator },
		tedis: { list: vi.fn().mockResolvedValue({ data: [] }) },
	},
}));
afterEach(() => {
	add.mockReset();
	addFileComment.mockReset();
	shareFile.mockReset();
	addCollaborator.mockReset();
	vi.restoreAllMocks();
	sessionStorage.clear();
});

it("keeps an unsent comment for its own task when the page is left", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const open = async (itemId: string) => {
		const root = createRoot(host);
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemCommentComposer itemId={itemId} />
				</QueryClientProvider>,
			),
		);
		return root;
	};
	const text = () => host.querySelector("textarea")!;
	let root = await open("one");
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(text(), "Half a thought");
		text().dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => root.unmount());
	root = await open("two");
	expect(text().value).toBe("");
	await act(async () => root.unmount());
	root = await open("one");
	expect(text().value).toBe("Half a thought");
	await act(async () => root.unmount());
	host.remove();
});

it("preserves a denied draft and focuses the empty composer after posting with Enter", async () => {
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
			idempotencyKey: expect.any(String),
			requestOwnerUpdate: true,
		});
		expect(textarea.value).toBe("Delegated to Codex yesterday.");
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"Access denied",
		);
		add.mockResolvedValueOnce({ id: "comment" });
		await act(async () => {
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
		expect(add).toHaveBeenCalledTimes(2);
		// The first try may have been saved: the same key keeps it to one comment.
		expect(add.mock.calls[1]).toEqual(add.mock.calls[0]);
		expect(textarea.value).toBe("");
		await vi.waitFor(() => expect(document.activeElement).toBe(textarea));
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("posts the identity of the person selected from the mention menu", async () => {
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
		const textarea = host.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(textarea, "  @Ad");
			textarea.setSelectionRange(5, 5);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await vi.waitFor(() =>
			expect(textarea.getAttribute("aria-controls")).toBeTruthy(),
		);
		await act(async () =>
			textarea.dispatchEvent(
				new KeyboardEvent("keydown", {
					key: "Enter",
					bubbles: true,
					cancelable: true,
				}),
			),
		);
		add.mockResolvedValueOnce({ id: "comment" });
		await act(async () => host.querySelector("form")!.requestSubmit());
		expect(add).toHaveBeenCalledExactlyOnceWith({
			id: "task",
			body: "@Ada",
			idempotencyKey: expect.any(String),
			requestOwnerUpdate: true,
			pickedMentions: [{ userId: "member-2", start: 0, end: 4 }],
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("orders file mentions by access and offers a file invitation only to a writer who can share", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const warning = vi.spyOn(toast, "warning").mockReturnValue("mention");
	vi.spyOn(toast, "success").mockReturnValue("shared");
	shareFile.mockResolvedValue({ status: "added" });
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OutputCommentsPanel
						outputId="the-file"
						threads={[]}
						clientAnswers={undefined}
						currentRevisionId={undefined}
						canComment
						kind="document"
						places={null}
						lastPlaces={new Map()}
						active={null}
						writing={{}}
						resolved={false}
						setResolved={vi.fn()}
						focus={vi.fn()}
						refresh={vi.fn()}
						close={vi.fn()}
						begin={vi.fn()}
						cancelWriting={vi.fn()}
						posted={vi.fn()}
					/>
				</QueryClientProvider>,
			),
		);
		const textarea = host.querySelector("textarea")!;
		const type = (value: string) =>
			act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(textarea, value);
				textarea.setSelectionRange(value.length, value.length);
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
		await type("@");
		await vi.waitFor(() =>
			expect(document.querySelector('[role="option"]')?.textContent).toContain(
				"Beatrice",
			),
		);

		for (const canShareFile of [false, true]) {
			addFileComment.mockResolvedValueOnce({
				threadId: "thread",
				cannotOpen: ["member-2"],
				canShareFile,
			});
			await type("@Ada");
			await act(async () =>
				textarea.dispatchEvent(
					new KeyboardEvent("keydown", {
						key: "Enter",
						bubbles: true,
						cancelable: true,
					}),
				),
			);
			await act(async () => host.querySelector("form")!.requestSubmit());
			await vi.waitFor(() => expect(textarea.value).toBe(""));
		}
		expect(warning).toHaveBeenNthCalledWith(
			1,
			"Ada cannot open this file and was not notified.",
			{ description: "Ask the person who shared the file to invite them." },
		);
		expect(warning.mock.calls[1]?.[0]).toBe(
			"Ada cannot open this file and was not notified.",
		);
		expect(shareFile).not.toHaveBeenCalled();
		const [action] = warning.mock.calls[1]![1]!.actions!;
		expect(action?.children).toBe("Share file (can comment)");
		await act(async () => Reflect.apply(action!.onClick!, undefined, []));
		expect(shareFile).toHaveBeenCalledExactlyOnceWith({
			resourceType: "output",
			resourceId: "the-file",
			person: "ada@example.test",
			fileRole: "comment",
		});
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

it("shows blocked tedis by the posted comment and adds only the selected tedi on request", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const body = "@Nova and @Finch, please check this.";
	const render = (threads: OsOutputCommentThread[]) =>
		root.render(
			<QueryClientProvider client={client}>
				<OutputCommentsPanel
					outputId="the-file"
					threads={threads}
					clientAnswers={undefined}
					currentRevisionId={undefined}
					canComment
					kind="document"
					places={null}
					lastPlaces={new Map()}
					active={null}
					writing={threads.length ? null : {}}
					resolved={false}
					setResolved={vi.fn()}
					focus={vi.fn()}
					refresh={vi.fn()}
					close={vi.fn()}
					begin={vi.fn()}
					cancelWriting={vi.fn()}
					posted={vi.fn()}
				/>
			</QueryClientProvider>,
		);
	try {
		await act(async () => render([]));
		addFileComment.mockResolvedValueOnce({
			threadId: "comment",
			commentId: "comment",
			tedisCannotOpen: [
				{
					tediId: "nova",
					name: "Nova",
					reason: "workspace",
					addToWorkspaceId: "home",
				},
				{ tediId: "finch", name: "Finch", reason: "workspace" },
			],
		});
		const textarea = host.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)!.set!.call(textarea, body);
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => host.querySelector("form")!.requestSubmit());
		await act(async () =>
			render([
				{
					id: "comment",
					anchor: {
						kind: "text",
						passage: { text: "This.", start: 0, before: "", after: "" },
					},
					present: true,
					revision: 1,
					resolvedAt: null,
					resolvedByType: null,
					resolvedById: null,
					comments: [
						{
							id: "comment",
							authorType: "user",
							authorId: "owner",
							authorName: "Owner",
							body,
							createdAt: "2026-12-30T00:00:00Z",
							own: true,
						},
					],
				},
			]),
		);
		const thread = host.querySelector("li")!;
		expect(thread.textContent).toContain(
			"Nova cannot open this file and did not run.",
		);
		expect(thread.textContent).toContain(
			"Finch cannot open this file and did not run. Ask someone who can share the workspace to add it.",
		);
		const buttons = [...thread.querySelectorAll("button")].filter((button) =>
			button.textContent?.includes("to workspace"),
		);
		expect(buttons.map((button) => button.textContent)).toEqual([
			"Add Nova to workspace (Can build)",
		]);
		expect(addCollaborator).not.toHaveBeenCalled();
		addCollaborator.mockResolvedValue({});
		await act(async () => buttons[0]?.click());
		expect(addCollaborator).toHaveBeenCalledExactlyOnceWith({
			workspaceId: "home",
			tediId: "nova",
			role: "build",
		});
		await vi.waitFor(() =>
			expect(thread.textContent).toContain("Mention it again"),
		);
		expect(addFileComment).toHaveBeenCalledTimes(1);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
