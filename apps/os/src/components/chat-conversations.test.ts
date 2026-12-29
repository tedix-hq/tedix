import { expect, it, vi } from "vite-plus/test";

const { readMessages, downloadMarkdownFile } = vi.hoisted(() => ({
	readMessages: vi.fn(),
	downloadMarkdownFile: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { kernelRuntime: { readMessages } },
}));
vi.mock("@/lib/query-options/home", () => ({
	homeConversationsQueryKey: vi.fn(),
}));
vi.mock("@/lib/conversation-markdown", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/conversation-markdown")>()),
	downloadMarkdownFile,
}));

import { downloadWorkspaceChatMarkdown } from "@/lib/workspace-chat-markdown";
import { downloadConversationMarkdown } from "./chat-conversations";

it.each([true, false])(
	"reports truncation only when another page remains after page 40 (more pages: %s)",
	async (hasMore) => {
		readMessages.mockReset();
		downloadMarkdownFile.mockClear();
		readMessages.mockImplementation(async ({ cursor }) => {
			const page = Number(cursor ?? 0) + 1;
			return {
				messages: Array.from({ length: 500 }, () => ({
					role: "user",
					createdAt: "2026-12-18T08:00:00.000Z",
					content: `Page ${page} message`,
				})),
				nextCursor: page < 40 || hasMore ? String(page) : null,
			};
		});

		await expect(downloadConversationMarkdown("chat", "Test")).resolves.toBe(
			hasMore,
		);
		expect(readMessages).toHaveBeenCalledTimes(40);
		expect(readMessages).toHaveBeenLastCalledWith({
			conversationId: "chat",
			limit: 500,
			cursor: "39",
		});
		expect(downloadMarkdownFile).toHaveBeenCalledOnce();
		const [filename, markdown] = downloadMarkdownFile.mock.calls[0]!;
		expect(filename).toBe("Test.md");
		expect(markdown).toContain("20000 messages");
		expect(markdown).toContain("Page 40 message");
		expect(
			markdown.includes("Transcript truncated after 20,000 messages"),
		).toBe(hasMore);
	},
);

it("saves every page of a workspace chat with who wrote each message", async () => {
	downloadMarkdownFile.mockClear();
	const event = (seq: number, type: string, body: object) => ({
		seq,
		type,
		conversationId: "c1",
		at: `2026-12-29T08:00:0${seq}.000Z`,
		...body,
	});
	const turn = (seq: number, turnId: string, text: string, authorId: string) =>
		event(seq, "turn.started", {
			turnId,
			text,
			authorId,
			authorKind: "person",
			respondingTediId: turnId === "t2" ? "maya" : null,
		});
	const reply = (seq: number, turnId: string, text: string) =>
		event(seq, "assistant.done", { turnId, messageId: `m${seq}`, text });
	const older = [turn(1, "t1", "First", "me"), reply(2, "t1", "Answer one")];
	const newer = [turn(3, "t2", "Second", "ana"), reply(4, "t2", "Answer two")];
	const fetched = vi.fn(async (url: string) =>
		Response.json(
			url.includes("before=3&") || url.endsWith("before=3")
				? { events: older, next: null, viewerId: "me" }
				: { events: newer, next: 3, viewerId: "me" },
		),
	);
	vi.stubGlobal("fetch", fetched);
	try {
		await downloadWorkspaceChatMarkdown(
			{ workspaceId: "w1", conversationId: "c1" },
			"Plan",
			(id) => ({ ana: "Ana", maya: "Maya" })[id] ?? id,
		);
	} finally {
		vi.unstubAllGlobals();
	}
	expect(fetched).toHaveBeenCalledTimes(2);
	const [, markdown] = downloadMarkdownFile.mock.calls[0]!;
	const parts = [...markdown.matchAll(/^## (.+?) · .+\n\n(.+)$/gm)];
	expect(parts.map(([, author, text]) => [author, text])).toEqual([
		["You", "First"],
		["Workspace agent", "Answer one"],
		["Ana", "Second"],
		["Maya", "Answer two"],
	]);
});
