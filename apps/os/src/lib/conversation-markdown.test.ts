import { describe, expect, it } from "vite-plus/test";
import {
	conversationMarkdownFilename,
	conversationToMarkdown,
} from "@/lib/conversation-markdown";

const msg = (
	id: string,
	role: "user" | "assistant",
	createdAt: string,
	content: string,
	attachments?: { fileName: string }[],
) =>
	({
		id,
		role,
		createdAt,
		content,
		attachments: attachments?.map((a) => ({
			...a,
			content: "",
			mimeType: "text/plain",
			type: "file" as const,
		})),
	}) as Parameters<typeof conversationToMarkdown>[1][number];

describe("conversationToMarkdown", () => {
	it("orders messages by time with speaker labels", () => {
		const md = conversationToMarkdown("Plan", [
			msg("2", "assistant", "2026-12-10T10:01:00Z", "Hi there"),
			msg("1", "user", "2026-12-10T10:00:00Z", "Hello"),
		]);
		expect(md.startsWith("# Plan\n")).toBe(true);
		expect(md.indexOf("## You")).toBeLessThan(md.indexOf("## Assistant"));
		expect(md.indexOf("Hello")).toBeLessThan(md.indexOf("Hi there"));
	});

	it("keeps an attachment-only message with its file names", () => {
		const md = conversationToMarkdown("T", [
			msg("1", "user", "2026-12-10T10:00:00Z", "", [
				{ fileName: "a.pdf" },
				{ fileName: "b.png" },
			]),
		]);
		expect(md).toContain("## You");
		expect(md).toContain("Attachments: a.pdf, b.png");
	});
});

describe("conversationMarkdownFilename", () => {
	it("removes path and reserved characters", () => {
		expect(conversationMarkdownFilename('a/b:c*"d?')).toBe("a b c d.md");
		expect(conversationMarkdownFilename("../..")).toBe("conversation.md");
		expect(conversationMarkdownFilename("   ")).toBe("conversation.md");
	});
});
