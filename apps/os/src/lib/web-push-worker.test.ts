// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

function worker() {
	const handlers: Record<string, (event: unknown) => void> = {};
	const showNotification = vi.fn();
	const openWindow = vi.fn();
	const self = {
		location: { origin: "https://team.os.example.test" },
		addEventListener: (name: string, handler: (event: unknown) => void) => {
			handlers[name] = handler;
		},
		clients: { matchAll: async () => [], openWindow, claim: vi.fn() },
		registration: { showNotification },
		navigator: {},
	};
	runInNewContext(
		readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8"),
		{ self, URL, Promise, setTimeout, clearTimeout, MessageChannel, Number },
	);
	const dispatch = async (name: string, extra: object) => {
		let work: Promise<unknown> | undefined;
		handlers[name]!({
			...extra,
			waitUntil: (promise: Promise<unknown>) => {
				work = promise;
			},
		});
		await work;
	};
	return { dispatch, showNotification, openWindow };
}
describe("push service worker", () => {
	it("opens the workspace a chat notification is about, and nothing else a payload names", async () => {
		const w = worker();
		const path =
			"/workspace/00000000-0000-4000-8000-0000000000a1?conversation=chat-1&pane=chat";
		await w.dispatch("push", {
			data: {
				json: () => ({
					title: "Launch",
					body: "Ada mentioned you.",
					url: path,
				}),
			},
		});
		expect(w.showNotification).toHaveBeenCalledWith(
			"Launch",
			expect.objectContaining({ data: { url: path } }),
		);
		await w.dispatch("notificationclick", {
			notification: { close: vi.fn(), data: { url: path } },
		});
		expect(w.openWindow).toHaveBeenLastCalledWith(
			`https://team.os.example.test${path}`,
		);
		for (const url of [
			"//evil.example.test/workspace/00000000-0000-4000-8000-0000000000a1",
			"/workspace/../settings",
			"/work/items/../settings",
			"/settings",
		]) {
			await w.dispatch("notificationclick", {
				notification: { close: vi.fn(), data: { url } },
			});
			expect(w.openWindow).toHaveBeenLastCalledWith(
				"https://team.os.example.test/work?tab=needs-you&type=decisions",
			);
		}
	});
});
