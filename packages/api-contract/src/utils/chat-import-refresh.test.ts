import { expect, it } from "vite-plus/test";
import {
	type ChatImportMessage,
	type ChatImportTranscript,
	type SavedChatImport,
	T3_CHAT_PROVIDER,
} from "../schemas/chat-import";
import { chatImportDigest, planChatRefresh } from "./chat-import-refresh";

const uuid = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** `u1:Text` is a person's message with ID u1; `u:Text` has no ID. */
function message(spec: string): ChatImportMessage {
	const [, kind, id, text] = /^([ua])(\w*):(.*)$/.exec(spec)!;
	return {
		role: kind === "u" ? "user" : "assistant",
		text: text!,
		source: id ? { id: kind! + id, runId: "run" } : { runId: "run" },
	};
}
const file = (
	specs: string[],
	thread: ChatImportTranscript["thread"] = { threadId: "t" },
): ChatImportTranscript[] => [
	{
		provider: T3_CHAT_PROVIDER,
		title: "Garden",
		thread,
		messages: specs.map(message),
	},
];
async function saved(
	specs: string[],
	n = 1,
	more: Partial<SavedChatImport> = {},
): Promise<SavedChatImport> {
	return {
		importId: uuid(n),
		chats: [
			{
				conversationId: uuid(n),
				title: `Chat ${n}`,
				number: 1,
				messages: await Promise.all(
					specs.map(message).map(async ({ role, text, source }) => ({
						...source,
						role,
						digest: await chatImportDigest(text),
						size: text.length,
					})),
				),
			},
		],
		...more,
	};
}
async function added(before: string[], after: string[]) {
	const result = await planChatRefresh([await saved(before)], file(after));
	return result.status === "ready"
		? result.plan.messages.map(({ text }) => text)
		: result.status;
}

it.each([
	["later messages by ID", ["u1:A", "a1:B"], ["u1:A", "a1:B", "u2:C"], ["C"]],
	["later messages without IDs", ["u:A", "a:B"], ["u:A", "a:B", "u:C"], ["C"]],
	["the same file", ["u1:A", "a1:B"], ["u1:A", "a1:B"], []],
	[
		"a repeated text that has its own ID",
		["u1:Go", "a1:Ok"],
		["u1:Go", "a1:Ok", "u2:Go", "a2:Ok"],
		["Go", "Ok"],
	],
	[
		"a reply that was unfinished last time",
		["u1:A", "u2:B"],
		["u1:A", "a1:Done", "u2:B", "a2:Yes"],
		["Done", "Yes"],
	],
	[
		"nothing from before the imported messages",
		["u2:B"],
		["u1:A", "u2:B", "u3:C"],
		["C"],
	],
	["one of two places it fits", ["u:Go"], ["u:Go", "u:Go"], "refused"],
	["an older file", ["u1:A", "a1:B"], ["u1:A"], "refused"],
	["a rewound thread", ["u1:A", "a1:B"], ["u1:A", "a2:C"], "refused"],
	["only the latest messages", ["u:A", "a:B"], ["a:B", "u:C"], "refused"],
	["a message listed twice", ["u1:A"], ["u1:A", "u2:B", "u2:B"], "refused"],
])("adds or refuses %s", async (_, before, after, expected) => {
	expect(await added(before, after)).toEqual(expected);
});

it("keeps the saved text of a message that changed and counts it", async () => {
	const result = await planChatRefresh(
		[await saved(["u1:A", "a1:B"])],
		file(["u1:A", "a1:B, edited", "u2:C"]),
	);
	expect(result).toMatchObject({
		status: "ready",
		plan: { changed: 1, messages: [{ text: "C" }] },
	});
});

it("updates the one import that fits and refuses when two do", async () => {
	const rewound = await saved(["u1:A", "a9:Z"], 2);
	const one = await saved(["u1:A"], 1);
	const export_ = file(["u1:A", "a1:B"]);
	expect(await planChatRefresh([rewound, one], export_)).toMatchObject({
		status: "ready",
		plan: { importId: uuid(1) },
	});
	expect(
		await planChatRefresh([one, await saved(["u1:A"], 3)], export_),
	).toMatchObject({ status: "refused", separate: false });
	expect(await planChatRefresh([], export_)).toEqual({ status: "none" });
});

it("refuses the same thread ID from another installation", async () => {
	const result = await planChatRefresh(
		[await saved(["u1:A"], 1, { environmentId: "one" })],
		file(["u1:A", "a1:B"], { threadId: "t", environmentId: "two" }),
	);
	expect(result).toMatchObject({ status: "refused", separate: true });
});

it("lists files nobody added yet and continues a full chat in the next part", async () => {
	const texts = Array.from(
		{ length: 120 },
		(_, index) => `u${index}:M${index}`,
	);
	const before = await saved(texts);
	before.chats[0]!.messages[0]!.files = ["f1"];
	const [transcript] = file(texts);
	transcript!.messages[0]!.files = [
		{ id: "f1", name: "a.png" },
		{ id: "f2", name: "b.png" },
	];
	const result = await planChatRefresh(
		[before],
		[transcript!, ...file(["u500:New", "a500:Reply"])],
	);
	expect(result).toMatchObject({
		status: "ready",
		plan: {
			messages: [],
			nextNumber: 2,
			chats: [
				{
					title: "Garden · 2/2",
					messages: [{ text: "New" }, { text: "Reply" }],
				},
			],
			savedFiles: [{ messageId: "u0", file: { id: "f2" } }],
		},
	});
	// A ChatGPT or Claude conversation stays one chat however long it gets.
	expect(
		await planChatRefresh(
			[before],
			[transcript!, ...file(["u500:New", "a500:Reply"])],
			true,
		),
	).toMatchObject({
		status: "ready",
		plan: { messages: [{ text: "New" }, { text: "Reply" }], chats: [] },
	});
});
