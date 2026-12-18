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
