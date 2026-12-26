import { expect, it } from "vite-plus/test";
import { inspectChatExport } from "./chat-export-reader";

it("indexes and previews by byte range across a chunk boundary inside an escaped string", async () => {
	const chat = JSON.stringify({
		name: "Crème ☕",
		updated_at: "2026-01-02T00:00:00Z",
		chat_messages: [{ sender: "human", text: 'What about [this], "Jane"?' }],
	});
	const escapeOffset = chat.indexOf('\\\"');
	const prefix = '\uFEFF [null, {"ignored":"café"},';
	const bytesBeforeChat = new TextEncoder().encode(prefix).length;
	const body =
		prefix +
		" ".repeat(1024 * 1024 - bytesBeforeChat - escapeOffset - 1) +
		chat +
		', {"title":"Second chat","update_time":1798761600,"mapping":{}}]';
	const file = new File([body], "conversations.json");
	const result = await inspectChatExport({ file });
	if (!("rows" in result)) throw new Error("Expected conversation titles");
	// Newest first, whichever way the export writes its dates.
	expect(result.rows.map((row) => row.title)).toEqual([
		"Second chat",
		"Crème ☕",
	]);
	expect(await inspectChatExport({ file, range: result.rows[1]! })).toEqual({
		transcripts: [
			{
				provider: "claude",
				title: "Crème ☕",
				messages: [{ role: "user", text: 'What about [this], "Jane"?' }],
			},
		],
	});
});

it("previews a conversation over the limits of one chat as linked parts", async () => {
	const chat_messages = Array.from({ length: 300 }, (_, index) => ({
		sender: index % 2 ? "assistant" : "human",
		text: `${index} ${"x".repeat(1000)}`,
	}));
	const file = new File(
		[JSON.stringify([{ name: "Long chat", chat_messages }])],
		"conversations.json",
	);
	const result = await inspectChatExport({ file });
	if (!("transcripts" in result)) throw new Error("Expected a preview");
	expect(result.transcripts.length).toBeGreaterThan(1);
	expect(result.transcripts.flatMap(({ messages }) => messages)).toHaveLength(
		300,
	);
	expect(
		result.transcripts.every(({ messages }) => messages[0]?.role === "user"),
	).toBe(true);
	expect(result.transcripts[0]?.title).toMatch(/^Long chat · 1\/\d+$/);
});

it.each([",]", "] false", ""])(
	"rejects an invalid array ending %j",
	async (ending) => {
		const file = new File(
			['[{"title":"Chat","mapping":{}}', ending],
			"conversations.json",
		);
		await expect(inspectChatExport({ file })).rejects.toThrow(
			"conversations JSON file",
		);
	},
);
