import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	chatImportProviderName,
	T3_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatImportApp } from "./chat-import-app";

const { save, navigate } = vi.hoisted(() => ({
	save: vi.fn(async () => ({
		workspaceId: "private",
		conversationId: "continued",
	})),
	navigate: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { conversations: { confirmImport: save } } },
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
		navigate.mockClear();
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
						<ChatImportApp />
					</QueryClientProvider>,
				),
			);
			await act(async () => host.querySelector("button")!.click());
			if (source === "recent") {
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
			expect(navigate).toHaveBeenCalledWith(
				expect.objectContaining({ to: "/chat" }),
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
	navigate.mockClear();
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
					<ChatImportApp />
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
		expect(document.body.textContent).toContain(
			`From ${chatImportProviderName(T3_CHAT_PROVIDER)}`,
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
		expect(navigate).not.toHaveBeenCalled();
		await act(async () => button("Import 2 linked chats").click());
		await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
		const calls = save.mock.calls as unknown as [
			{
				importId: string;
				part: { previousImportId?: string; nextImportId?: string };
			},
		][];
		const [first, second, again, last] = calls.map(([call]) => call);
		expect(calls).toHaveLength(4);
		expect([again, last]).toEqual([first, second]);
		expect(first!.part.nextImportId).toBe(second!.importId);
		expect(second!.part.previousImportId).toBe(first!.importId);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});
