import { expect, it } from "vite-plus/test";
import { inspectChatExport } from "./chat-export-reader";

it("indexes and previews by byte range across a chunk boundary inside an escaped string", async () => {
	const chat = JSON.stringify({
		name: "Crème ☕",
		chat_messages: [{ sender: "human", text: 'What about [this], "Jane"?' }],
	});
	const escapeOffset = chat.indexOf('\\\"');
	const prefix = '\uFEFF [null, {"ignored":"café"},';
	const bytesBeforeChat = new TextEncoder().encode(prefix).length;
	const body =
		prefix +
		" ".repeat(1024 * 1024 - bytesBeforeChat - escapeOffset - 1) +
		chat +
		', {"title":"Second chat","mapping":{}}]';
	const file = new File([body], "conversations.json");
	const result = await inspectChatExport({ file });
	if (!("rows" in result)) throw new Error("Expected conversation titles");
	expect(result.rows.map((row) => row.title)).toEqual([
		"Crème ☕",
		"Second chat",
	]);
	expect(await inspectChatExport({ file, range: result.rows[0]! })).toEqual({
		transcripts: [
			{
				provider: "claude",
				title: "Crème ☕",
				messages: [{ role: "user", text: 'What about [this], "Jane"?' }],
			},
		],
	});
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
