import { describe, expect, it, vi } from "vite-plus/test";
import { readChatExport } from "@tedix/api-contract/utils/chat-import";
import { previewChatShare } from "./chat-import-share";

const shareId = "73ddfdef-74d0-4d9b-9f52-aa48140a8cce";

describe("conversation share previews", () => {
	it("reads the published ChatGPT branch from the indexed router payload without running scripts", async () => {
		const pool = [
			{ _1: 2, _3: 4 },
			"title",
			"Fictional expedition",
			"linear_conversation",
			[5, 17],
			{ _6: 7 },
			"message",
			{ _8: 9, _12: 13 },
			"author",
			{ _10: 11 },
			"role",
			"user",
			"content",
			{ _14: 15, _25: 16 },
			"content_type",
			"text",
			[21],
			{ _6: 18 },
			{ _8: 19, _12: 22 },
			{ _10: 20 },
			"assistant",
			"What is our expedition’s code word?",
			{ _14: 15, _25: 23 },
			[24],
			"Juniper.",
			"parts",
		];
		const body = JSON.stringify(pool);
		const fetchShare = vi.fn<typeof fetch>(
			async () =>
				new Response(`<script>window.streamController.enqueue(${JSON.stringify(body.slice(0, 150))})</script>
				<script>window.streamController.enqueue(${JSON.stringify(body.slice(150) + "\n")})</script>`),
		);

		await expect(
			previewChatShare(
				`https://chatgpt.com/share/${shareId}?shared=1`,
				fetchShare,
			),
		).resolves.toEqual({
			provider: "chatgpt",
			title: "Fictional expedition",
			messages: [
				{ role: "user", text: "What is our expedition’s code word?" },
				{ role: "assistant", text: "Juniper." },
			],
		});
		expect(fetchShare).toHaveBeenCalledWith(
			`https://chatgpt.com/share/${shareId}`,
			expect.objectContaining({ redirect: "manual", cache: "no-store" }),
		);
	});

	it("reads a real transcript script and ignores script markup in an HTML comment", async () => {
		const data = {
			name: "Fictional garden",
			chat_messages: [
				{ sender: "human", text: "Name the imaginary garden." },
				{
					sender: "assistant",
					content: [{ type: "text", text: "Silver Fern &amp; Moss." }],
				},
			],
		};
		const commented = JSON.stringify({ ...data, name: "Commented draft" });
		await expect(
			previewChatShare(
				`https://claude.ai/share/${shareId}`,
				async () =>
					new Response(
						`<!-- <script type="application/json">${commented}</script> -->
						<SCRIPT data-note="two > one" type="application/json">${JSON.stringify(data)}</SCRIPT >`,
					),
			),
		).resolves.toEqual({
			provider: "claude",
			title: "Fictional garden",
			messages: [
				{ role: "user", text: "Name the imaginary garden." },
				{ role: "assistant", text: "Silver Fern &amp; Moss." },
			],
		});
	});

	it("does not fetch an unsupported URL and offers export for blocked or redirected links", async () => {
		const fetchShare = vi.fn<typeof fetch>(
			async () => new Response(null, { status: 403 }),
		);
		await expect(
			previewChatShare("https://chatgpt.com/c/private", fetchShare),
		).rejects.toThrow("share link");
		expect(fetchShare).not.toHaveBeenCalled();
		await expect(
			previewChatShare(`https://claude.ai/share/${shareId}`, fetchShare),
		).rejects.toThrow("choose a JSON export");
		fetchShare.mockResolvedValueOnce(
			new Response(
				'{"name":"Moved","chat_messages":[{"sender":"human","text":"Hi"}]}',
				{ status: 302, headers: { location: "https://elsewhere.example/" } },
			),
		);
		await expect(
			previewChatShare(`https://claude.ai/share/${shareId}`, fetchShare),
		).rejects.toThrow("choose a JSON export");
		expect(fetchShare).toHaveBeenCalledTimes(2);
	});

	it("explains how to recover from an unsupported export or unreadable share page", async () => {
		expect(() => readChatExport('{"preferences":{}}')).toThrow(
			"not a supported ChatGPT or Claude conversation export",
		);
		await expect(
			previewChatShare(
				`https://claude.ai/share/${shareId}`,
				async () => new Response("<html><title>Claude</title></html>"),
			),
		).rejects.toThrow("Choose the conversations JSON file");
	});
});
