import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	chatImportProviderName,
	type SavedChatImport,
	T3_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import { chatImportDigest } from "@tedix/api-contract/utils/chat-import-refresh";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	type ChatExportRequest,
	inspectChatExport,
} from "@/lib/chat-export-reader";
import { getChatImport } from "@/lib/chat-import-store";
import { ChatImportApp } from "./chat-import-app";

const { save, find, refresh, upload, onSelect } = vi.hoisted(() => ({
	find: vi.fn(async () => ({
		workspaceId: "private",
		imports: [] as SavedChatImport[],
	})),
	refresh: vi.fn(async (input: unknown) => input),
	upload: vi.fn(async (_workspaceId: string, _file: File) => ({
		resourceId: "uploaded",
	})),
	save: vi.fn(async () => ({
		workspaceId: "private",
		conversationId: "continued",
	})),
	onSelect: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			conversations: {
				confirmImport: save,
				findImport: find,
				refreshImport: refresh,
			},
		},
	},
}));
vi.mock("@/lib/workspace-file-upload", () => ({
	uploadWorkspaceChatFile: upload,
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		osWorkspaces: { workspaces: { personal: { key: () => ["private"] } } },
	},
}));

it.each(["file", "recent"])(
	"previews a local session via %s before sending only confirmed dialogue to private Chats",
	async (source) => {
		save.mockClear();
		onSelect.mockClear();
		const userAgent = vi
			.spyOn(window.navigator, "userAgent", "get")
			.mockReturnValue(source === "recent" ? "TedixRecentChats/1" : "browser");
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const client = new QueryClient();
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<ChatImportApp onSelect={onSelect} />
					</QueryClientProvider>,
				),
			);
			await act(async () => host.querySelector("button")!.click());
			if (source === "recent") {
				expect(document.body.textContent).not.toContain("~/.codex/sessions");
				await act(async () =>
					Array.from(document.querySelectorAll("button"))
						.find((b) => b.textContent?.startsWith("From Claude Code"))!
						.click(),
				);
				expect(document.body.textContent).toContain("Recent conversations");
				await act(async () => {
					window.dispatchEvent(
						new CustomEvent("tedix-recent-chat", {
							detail: {
								transcript: {
									provider: "codex",
									title: "Codex: Where?",
									messages: [{ role: "user", text: "Where?" }],
								},
								omitted: true,
							},
						}),
					);
				});
				expect(document.body.textContent).toContain(
					"Earlier messages were left out",
				);
			} else {
				expect(document.body.textContent).not.toContain("Recent conversations");
				const input =
					document.querySelector<HTMLInputElement>('input[type="file"]')!;
				const file = new File(
					[
						JSON.stringify({
							type: "event_msg",
							payload: {
								type: "user_message",
								message: "Where?",
								metadata: "private detail",
							},
						}),
					],
					"rollout.jsonl",
				);
				Object.defineProperty(input, "files", { value: [file] });
				await act(async () => {
					input.dispatchEvent(new Event("change", { bubbles: true }));
				});
			}
			expect(document.body.textContent).toContain("Where?");
			expect(save).not.toHaveBeenCalled();
			const confirm = Array.from(document.querySelectorAll("button")).find(
				(b) => b.textContent === "Import and open chat",
			)!;
			await act(async () => confirm.click());
			expect(save).toHaveBeenCalledExactlyOnceWith({
				importId: expect.any(String),
				transcript: {
					provider: "codex",
					title: "Codex: Where?",
					messages: [{ role: "user", text: "Where?" }],
				},
			});
			expect(onSelect).toHaveBeenCalledWith(
				expect.stringContaining("continued"),
			);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
			userAgent.mockRestore();
			vi.unstubAllGlobals();
		}
	},
);

it("previews each part of a long conversation and resumes a failed import with the same chats", async () => {
	save.mockClear();
	onSelect.mockClear();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const button = (name: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(b) => b.textContent === name,
		)!;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ChatImportApp onSelect={onSelect} />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const input =
			document.querySelector<HTMLInputElement>('input[type="file"]')!;
		const items = Array.from({ length: 121 }, (_, index) => ({
			item: {
				type: "user_message",
				createdBy: "user",
				text: `Prompt ${index}.`,
			},
		}));
		const header = {
			threadId: "example-thread",
			environmentId: "example",
			title: "Example",
		};
		Object.defineProperty(input, "files", {
			value: [
				new File(
					[[header, ...items].map((row) => JSON.stringify(row)).join("\n")],
					"thread.jsonl",
				),
			],
		});
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				`From ${chatImportProviderName(T3_CHAT_PROVIDER)}`,
			),
		);
		expect(document.body.textContent).toContain("Part 1 of 2");
		expect(document.body.textContent).not.toContain("Prompt 120.");
		await act(async () => button("Next part").click());
		expect(document.body.textContent).toContain("Prompt 120.");
		expect(save).not.toHaveBeenCalled();

		save
			.mockResolvedValueOnce({ workspaceId: "private", conversationId: "one" })
			.mockRejectedValueOnce(new Error("offline"));
		await act(async () => button("Import 2 linked chats").click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')?.textContent).toContain(
				"1 of 2 parts were imported",
			),
		);
		expect(onSelect).not.toHaveBeenCalled();
		await act(async () => button("Import 2 linked chats").click());
		await vi.waitFor(() => expect(onSelect).toHaveBeenCalledOnce());
		const calls = save.mock.calls as unknown as [
			{
				importId: string;
				part: { previousImportId?: string; firstImportId?: string };
			},
		][];
		const [first, second, again, last] = calls.map(([call]) => call);
		expect(calls).toHaveLength(4);
		expect([again, last]).toEqual([first, second]);
		expect(second!.part.firstImportId).toBe(first!.importId);
		expect(second!.part.previousImportId).toBe(first!.importId);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("shows new messages and missing files of a newer thread file, then saves only those", async () => {
	save.mockClear();
	onSelect.mockClear();
	find.mockResolvedValue({
		workspaceId: "private",
		imports: [
			{
				importId: "saved",
				chats: [
					{
						conversationId: "saved",
						title: "My garden",
						number: 1,
						messages: [
							{
								id: "m1",
								role: "user",
								digest: await chatImportDigest("Old question."),
								size: 13,
							},
						],
					},
				],
			},
		],
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const button = (name: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
		)!;
	const pick = async (input: HTMLInputElement, file: File) => {
		Object.defineProperty(input, "files", {
			value: [file],
			configurable: true,
		});
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
	};
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ChatImportApp onSelect={onSelect} />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const thread = [
			{ threadId: "t", environmentId: "e", title: "Garden" },
			{
				item: {
					type: "user_message",
					messageId: "m1",
					text: "Old question.",
					attachments: [{ id: "f1", name: "plan.txt", sizeBytes: 4 }],
				},
			},
			{
				item: {
					type: "assistant_message",
					messageId: "m2",
					text: "New reply.",
				},
			},
		];
		await pick(
			document.querySelector<HTMLInputElement>('input[type="file"]')!,
			new File(
				[thread.map((row) => JSON.stringify(row)).join("\n")],
				"t.jsonl",
			),
		);
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Update “My garden”"),
		);
		expect(document.body.textContent).toContain("1 new message will be added");
		expect(document.body.textContent).toContain("1 file is not in the export");
		const preview = document.querySelector("ol")!.textContent;
		expect(preview).toContain("New reply.");
		expect(preview).not.toContain("Old question.");
		expect(upload).not.toHaveBeenCalled();
		expect(refresh).not.toHaveBeenCalled();

		await act(async () => button("Choose file for plan.txt").click());
		const plan = new File(["fern"], "plan.txt");
		await pick(
			document.querySelector<HTMLInputElement>(
				'input[aria-label="File for an imported message"]',
			)!,
			plan,
		);
		// The first try fails after the upload; the second does not send it again.
		refresh.mockRejectedValueOnce(new Error("offline"));
		await act(async () => button("Update and open chat").click());
		await vi.waitFor(() =>
			expect(document.querySelector('[role="alert"]')).not.toBeNull(),
		);
		await act(async () => button("Update and open chat").click());
		await vi.waitFor(() => expect(onSelect).toHaveBeenCalledOnce());
		expect(upload).toHaveBeenCalledExactlyOnceWith("private", plan);
		expect(refresh).toHaveBeenLastCalledWith({
			conversationId: "saved",
			savedMessages: 1,
			messages: [
				{ role: "assistant", text: "New reply.", source: { id: "m2" } },
			],
			files: [
				{
					messageId: "m1",
					files: [{ id: "f1", name: "plan.txt", outputId: "uploaded" }],
				},
			],
		});
		expect(save).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("imports several chosen conversations in one go and retries only the failed one with the same chat", async () => {
	save.mockReset();
	onSelect.mockClear();
	const digest = await chatImportDigest("Prompt known");
	find.mockImplementation((async ({ threadId }: { threadId: string }) => ({
		workspaceId: "private",
		imports:
			threadId === "known"
				? [
						{
							importId: "known",
							chats: [
								{
									conversationId: "known-chat",
									title: "known",
									number: 1,
									messages: [{ id: "m-known", role: "user", digest, size: 12 }],
								},
							],
						},
					]
				: [],
	})) as never);
	vi.stubGlobal(
		"Worker",
		class {
			onmessage?: (event: { data: unknown }) => void;
			postMessage(request: ChatExportRequest) {
				void inspectChatExport(request).then(
					(data) => this.onmessage?.({ data }),
					(error: Error) =>
						this.onmessage?.({ data: { error: error.message } }),
				);
			}
			terminate() {}
		},
	);
	const conversation = (id: string, day: number, text = `Prompt ${id}`) => ({
		uuid: id,
		name: id,
		updated_at: `2026-12-0${day}T10:00:00Z`,
		chat_messages: text ? [{ uuid: `m-${id}`, sender: "human", text }] : [],
	});
	const host = document.createElement("div");
	document.body.append(host);
	let root = createRoot(host);
	const client = new QueryClient();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const button = (name: string) =>
		Array.from(document.querySelectorAll("button")).find(
			(b) => (b.getAttribute("aria-label") ?? b.textContent) === name,
		)!;
	const tick = async (index: number) =>
		act(async () =>
			document
				.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
				[index]!.click(),
		);
	const count = () => document.querySelector('[role="status"]')?.textContent;
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ChatImportApp onSelect={onSelect} />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		const input =
			document.querySelector<HTMLInputElement>('input[type="file"]')!;
		Object.defineProperty(input, "files", {
			value: [
				new File(
					[
						JSON.stringify([
							conversation("oldest", 1),
							conversation("known", 2),
							conversation("flaky", 3),
							conversation("empty", 4, ""),
							conversation("unwanted", 5),
						]),
					],
					"conversations.json",
				),
			],
		});
		await act(async () => {
			input.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain("Select all 5"),
		);
		// The list is newest first: take all, then leave the newest out.
		await tick(0);
		await tick(1);

		let finishFirst = () => {};
		save
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishFirst = () =>
							resolve({ workspaceId: "private", conversationId: "one" });
					}),
			)
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ workspaceId: "private", conversationId: "two" });
		await act(async () => button("Import 4 conversations").click());
		await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());

		// Leaving the chat page does not stop it, but leaving the tab asks first.
		await act(async () => root.unmount());
		const leaving = () => {
			const event = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(event);
			return event.defaultPrevented;
		};
		expect(leaving()).toBe(true);
		await act(async () => finishFirst());
		await vi.waitFor(() => expect(getChatImport().batch?.running).toBe(false));
		expect(leaving()).toBe(false);
		root = createRoot(host);
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ChatImportApp onSelect={onSelect} />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		await vi.waitFor(() =>
			expect(count()).toContain("1 imported, 1 already there, 2 failed"),
		);
		expect(document.body.textContent).toContain("Failed: offline");
		await act(async () => button("Try again").click());
		await vi.waitFor(() =>
			expect(count()).toContain("2 imported, 1 already there, 1 failed"),
		);
		const calls = save.mock.calls as unknown as [
			{ importId: string; transcript: { title: string } },
		][];
		expect(calls.map(([call]) => call.transcript.title)).toEqual([
			"oldest",
			"flaky",
			"flaky",
		]);
		expect(calls[2]![0].importId).toBe(calls[1]![0].importId);
		expect(onSelect).not.toHaveBeenCalled();

		// More can be chosen without picking the file again.
		await act(async () => button("Import more").click());
		expect(document.body.textContent).toContain("Select all 5");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
