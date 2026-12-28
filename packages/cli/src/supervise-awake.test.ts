import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { holdAwake } from "./supervise-awake";

test.each([
	[
		"error",
		"keep-awake: caffeinate could not start; runs may stop during sleep",
	],
	[
		"spawn",
		"keep-awake: holding idle sleep off (and lid-close sleep while on power)",
	],
] as const)("logs only the keep-awake result on %s", (event, message) => {
	const child = Object.assign(new EventEmitter(), { kill: () => true });
	const messages: string[] = [];
	holdAwake((line) => messages.push(line), {
		platform: "darwin",
		spawn: () => child,
	});

	const beforeEvent = messages.slice();
	child.emit(event);

	expect(messages).toEqual([message]);
	expect(beforeEvent).toEqual([]);
});

test("a reload waits for the old sleep helper to close after signalling it", async () => {
	const child = Object.assign(new EventEmitter(), { kill: () => true });
	const release = holdAwake(() => {}, {
		platform: "darwin",
		spawn: () => child,
	});
	let reaped = false;
	const done = release().then(() => {
		reaped = true;
	});
	await Promise.resolve();
	expect(reaped).toBe(false);
	child.emit("close");
	await done;
	expect(reaped).toBe(true);
});
