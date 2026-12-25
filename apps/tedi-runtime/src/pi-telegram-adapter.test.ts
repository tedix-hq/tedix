/**
 * A failed Telegram request must not put the bot token in a log. The Telegram
 * and Chat libraries are real; only the network and the state store are faked.
 */
import assert from "node:assert/strict";
import { inspect } from "node:util";
const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
mock.module("agents/chat-sdk", () => ({
	ChatSdkStateAgent: class {},
	createChatSdkState: () => ({}),
}));
const { PiTelegram } = await import("./pi-telegram");

const token = "123456:AAsecret_bot-token";
const service = new PiTelegram({} as never, {
	token,
	userName: "testbot",
	secretToken: "webhook-secret",
});
const adapter = service["adapter"];

const logged: string[] = [];
console.error = (...args: unknown[]) => {
	logged.push(inspect(args, { depth: null, showHidden: true }));
};
const realFetch = globalThis.fetch;
const requested: string[] = [];
globalThis.fetch = (async (input: string) => {
	requested.push(input);
	if (input.endsWith("/getFile"))
		return Response.json({ ok: true, result: { file_path: "a.png" } });
	throw new TypeError(`Fetch API cannot load: ${input}`);
}) as unknown as typeof fetch;

try {
	for (const request of [
		() => adapter.startTyping("telegram:1"),
		() => adapter["downloadFile"]("file-1"),
	]) {
		// The library logs whatever a message task throws.
		const task = service["chat"].processMessage(
			adapter,
			"telegram:1",
			async () => {
				await request();
				throw new Error("the request should have failed");
			},
		);
		await assert.rejects(Promise.resolve(task), { name: "NetworkError" });
	}
} finally {
	globalThis.fetch = realFetch;
}

assert.equal(requested.filter((url) => url.includes(token)).length, 3);
assert.equal(logged.length, 2);
for (const line of logged) {
	assert.match(line, /Fetch API cannot load/);
	assert.ok(!line.includes("AAsecret_bot-token"), line);
}
