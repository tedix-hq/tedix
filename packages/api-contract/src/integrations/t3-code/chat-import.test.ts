import { expect, it } from "vite-plus/test";
import { chatExportEntry, readSessionFile } from "../../utils/chat-import-file";

function lines(...rows: unknown[]) {
	return rows.map((row) => JSON.stringify(row)).join("\n");
}

const readShown = (messages: unknown[]) =>
	chatExportEntry({
		thread: { threadId: "example-thread", title: "Example garden" },
		messages,
		error: null,
	})!.read();

it("reads a shown T3 Code thread with who sent each prompt, without system text or secrets", () => {
	const chats = readShown([
		{ role: "system", createdBy: "system", text: "hidden instructions" },
		{ role: "user", createdBy: "user", text: "Plant what?" },
		{
			role: "assistant",
			createdBy: "agent",
			text: `Ferns. password=${"fictional-pass"} ghp_${"a1".repeat(18)} https://me:${"pw"}@example.com/x`,
		},
		{ role: "user", createdBy: "agent", text: "Check the soil." },
	]);
	expect(chats).toEqual([
		{
			provider: "t3-code",
			title: "Example garden",
			thread: { threadId: "example-thread" },
			messages: [
				{ role: "user", text: "Plant what?" },
				{
					role: "assistant",
					text: "Ferns. password=[Secret removed] [Secret removed] https://[Secret removed]@example.com/x",
				},
				{ role: "user", text: "Check the soil.", sender: "agent" },
			],
		},
	]);
});

it("reads a saved T3 Code thread file without tools, thinking or unfinished replies", () => {
	const item = (fields: object) => ({ position: 0, item: fields });
	const { transcripts: chats } = readSessionFile(
		lines(
			{ title: "Garden", environmentId: "env", threadId: "example-thread" },
			item({
				type: "user_message",
				createdBy: "user",
				text: "Plant what?",
				messageId: "m1",
				attachments: [
					{
						id: "f1",
						name: "garden/plan.png",
						sizeBytes: 3,
						path: "/private/plan.png",
						source: { text: "hidden accessibility text" },
					},
				],
				context: "hidden context",
			}),
			item({ type: "reasoning", text: "hidden thinking" }),
			item({ type: "command_execution", output: "hidden output" }),
			item({ type: "user_message", createdBy: "system", text: "hidden note" }),
			item({ type: "assistant_message", text: "Ferns.", streaming: false }),
			item({ type: "assistant_message", text: "And al", streaming: true }),
		),
	);
	expect(chats[0]?.messages).toEqual([
		{
			role: "user",
			text: "Plant what?",
			source: { id: "m1" },
			files: [{ id: "f1", name: "garden plan.png", size: 3 }],
		},
		{ role: "assistant", text: "Ferns." },
	]);
});

it("splits a long T3 Code thread into parts without losing or repeating text", () => {
	const messages = Array.from({ length: 150 }, (_, index) => [
		{ role: "user", createdBy: "user", text: `Question ${index}` },
		{ role: "assistant", createdBy: "agent", text: `Answer ${index}` },
	]).flat();
	const long = "🌿".repeat(50_000);
	messages.push({ role: "assistant", createdBy: "agent", text: long });
	const chats = readShown(messages);
	expect(chats.length).toBeGreaterThan(3);
	expect(chats.map(({ title }) => title)).toEqual(
		chats.map((_, index) => `Example garden · ${index + 1}/${chats.length}`),
	);
	expect(chats.slice(0, 3).map(({ messages }) => messages[0]?.role)).toEqual([
		"user",
		"user",
		"user",
	]);
	expect(
		chats.flatMap(({ messages }) => messages.map(({ text }) => text)).join(""),
	).toBe(messages.map(({ text }) => text).join(""));
});

const notice =
	"T3 Code · EXAMPLE · 1/2\n\nPrivate history imported from T3 Code using the ChatGPT export format. Speaker labels reflect the import format.";

it.each([
	["the exact opening note", notice, "t3-code"],
	["a quoted note", `Someone wrote: ${notice}`, "chatgpt"],
	["a mention of T3 Code", "T3 Code · EXAMPLE · 1/2", "chatgpt"],
])("names the source of a ChatGPT file by %s", (_, text, provider) => {
	const entry = chatExportEntry({
		title: "EXAMPLE",
		current_node: "a",
		mapping: {
			a: {
				parent: null,
				message: {
					author: { role: "user" },
					content: { content_type: "text", parts: [text] },
				},
			},
		},
	});
	expect(entry?.read()).toMatchObject([
		{ provider, messages: [{ role: "user", text }] },
	]);
});

it("leaves out a reply that was still being written, so a newer file can add it", () => {
	const [chat] = chatExportEntry({
		thread: {
			threadId: "side",
			title: "Side",
			activeRunId: "r2",
			relationshipToParent: "fork",
		},
		messages: [
			{ role: "user", runId: "r1", text: "One?" },
			{ role: "assistant", runId: "r1", text: "One." },
			{ role: "user", runId: "r2", text: "Two?" },
			{ role: "assistant", runId: "r2", text: "Tw" },
		],
	})!.read();
	expect(chat?.thread).toEqual({ threadId: "side", side: true });
	expect(chat?.messages.map(({ text }) => text)).toEqual([
		"One?",
		"One.",
		"Two?",
	]);
});
