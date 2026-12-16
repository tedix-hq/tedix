import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	readRecoverableChatSend,
	type RecoverableChatSend,
	saveRecoverableChatSend,
} from "./chat-send-recovery";

afterEach(() => vi.unstubAllGlobals());

it("keeps only the newest of three recoverable first sends", () => {
	const storage = new Map<string, string>();
	vi.stubGlobal("window", {
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
		},
	});
	const key = "tedix-os:chat-bootstrap:home";
	const newest: RecoverableChatSend = {
		conversationId: "conversation-3",
		idempotencyKey: "send-3",
		content: "",
		draftContent: "",
		attachments: [
			{
				type: "file",
				fileName: "notes.txt",
				mimeType: "text/plain",
				content: "notes",
			},
		],
	};

	saveRecoverableChatSend(key, {
		...newest,
		conversationId: "conversation-1",
		idempotencyKey: "send-1",
	});
	saveRecoverableChatSend(key, {
		...newest,
		conversationId: "conversation-2",
		idempotencyKey: "send-2",
	});
	saveRecoverableChatSend(key, newest);

	expect(JSON.parse(storage.get(key) ?? "[]")).toEqual([newest]);
	expect(readRecoverableChatSend(key)).toEqual(newest);
});
