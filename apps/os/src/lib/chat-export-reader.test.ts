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
		oneChat: true,
	});
});

it("reads a conversation over the limits of one request as parts of one chat", async () => {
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
	expect(result.oneChat).toBe(true);
	expect(result.transcripts.length).toBeGreaterThan(1);
	expect(result.transcripts.flatMap(({ messages }) => messages)).toHaveLength(
		300,
	);
	expect(
		result.transcripts.every(
			({ title, messages }) =>
				title === "Long chat" && messages[0]?.role === "user",
		),
	).toBe(true);
	// The last part is what a follow-up sends to the model: the newest turns.
	expect(result.transcripts.at(-1)?.messages.at(-1)?.text).toMatch(/^299 /);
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

/** A .zip with one deflated entry per name, as an export tool writes it. */
async function zipOf(files: Record<string, string>) {
	const chunks: BlobPart[] = [];
	const list: Uint8Array<ArrayBuffer>[] = [];
	let offset = 0;
	for (const [path, text] of Object.entries(files)) {
		const name = new TextEncoder().encode(path);
		const data = new Uint8Array(
			await new Response(
				new Blob([text])
					.stream()
					.pipeThrough(new CompressionStream("deflate-raw")),
			).arrayBuffer(),
		);
		const header = (signature: number, fixed: number, sizeAt: number) => {
			const bytes = new Uint8Array(fixed + name.length);
			const view = new DataView(bytes.buffer);
			view.setUint32(0, signature, true);
			view.setUint16(sizeAt - 10, 8, true);
			view.setUint32(sizeAt, data.length, true);
			view.setUint32(sizeAt + 4, text.length, true);
			view.setUint16(sizeAt + 8, name.length, true);
			bytes.set(name, fixed);
			return { bytes, view };
		};
		const local = header(0x04034b50, 30, 18);
		const central = header(0x02014b50, 46, 20);
		central.view.setUint32(42, offset, true);
		chunks.push(local.bytes, data);
		list.push(central.bytes);
		offset += local.bytes.length + data.length;
	}
	const end = new DataView(new ArrayBuffer(22));
	end.setUint32(0, 0x06054b50, true);
	end.setUint16(10, list.length, true);
	end.setUint32(
		12,
		list.reduce((sum, entry) => sum + entry.length, 0),
		true,
	);
	end.setUint32(16, offset, true);
	return new File([...chunks, ...list, end], "export.zip");
}

it("reads the conversations of an export .zip without unpacking it first", async () => {
	const file = await zipOf({
		"users.json": "[]",
		"conversations.json": JSON.stringify([
			{ name: "Garden", chat_messages: [{ sender: "human", text: "Roses?" }] },
			{ name: "Kitchen", chat_messages: [{ sender: "human", text: "Soup?" }] },
		]),
	});
	const result = await inspectChatExport({ file });
	if (!("rows" in result) || !result.file) throw new Error("Expected titles");
	expect(result.rows.map((row) => row.title)).toEqual(["Garden", "Kitchen"]);
	expect(
		await inspectChatExport({ file: result.file, range: result.rows[1]! }),
	).toMatchObject({
		transcripts: [{ title: "Kitchen", messages: [{ text: "Soup?" }] }],
	});
	await expect(
		inspectChatExport({ file: await zipOf({ "users.json": "[]" }) }),
	).rejects.toThrow("no conversations file");
});
