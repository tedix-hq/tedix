import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";

mock.module("electron", () => ({ nativeImage: {} }));
const { controlPage } = await import("./browser-control");

const origin = "https://example.test";
const snapshot = { action: "snapshot", tab: "shared" } as const;

function tab(startWithPersonAt?: number) {
	let attached = false;
	let selectedSecret = false;
	let asking = false;
	const page = Object.assign(new EventEmitter(), {
		getURL: () => origin,
		isDestroyed: () => false,
		debugger: Object.assign(new EventEmitter(), {
			isAttached: () => attached,
			attach: () => (attached = true),
			detach: () => (attached = false),
			sendCommand: async () => ({}),
		}),
		session: {
			webRequest: {
				onBeforeRequest() {},
				onCompleted() {},
				onErrorOccurred() {},
			},
		},
		executeJavaScriptInIsolatedWorld: async (world: number) =>
			world === 102 ? selectedSecret : "Snapshot read",
	});
	const control = controlPage(page as unknown as Electron.WebContents, origin, {
		shared: true,
		startWithPersonAt,
		onTransfer() {},
		onClose: () => "Closed",
		onInput: () => control.transfer(),
		onAct() {},
		asking: () => asking,
		pickFiles: async () => null,
		recorder: { current: null } as never,
		downloads: { takeNotice: () => "", dropTedi() {} } as never,
		cursor: { setOnPress() {}, hide() {}, end() {} } as never,
		passkeys: { setRefused() {}, ready: async () => true } as never,
		confirm: { waiting: false, cancel() {}, clear() {} } as never,
		drawnWidth: () => 800,
		drawn: () => true,
	});
	function input(kind: "click" | "key") {
		const event = { preventDefault: mock(() => {}) };
		if (kind === "click")
			page.emit("before-mouse-event", event, { type: "mouseDown", x: 5, y: 5 });
		else page.emit("before-input-event", event, { type: "keyDown", key: "a" });
		return event;
	}
	return {
		control,
		input,
		selectSecret: (next: boolean) => (selectedSecret = next),
		ask: (next: boolean) => (asking = next),
	};
}

afterEach(() => setSystemTime());

test("page input takes control and only a newer chat message can resume", async () => {
	setSystemTime(1_000);
	const { control, input } = tab();
	expect(await control.run(snapshot, false, 1_000)).toBe("Snapshot read");

	setSystemTime(2_000);
	expect(input("click").preventDefault).not.toHaveBeenCalled();
	expect(control.human).toBe(true);
	expect(await control.run(snapshot, false, 1_000)).toContain("Paused");
	expect(await control.run(snapshot)).toContain("Paused");

	setSystemTime(3_000);
	expect(await control.run(snapshot, false, 3_000)).toBe("Snapshot read");
	expect(control.human).toBe(false);
	expect(await control.run(snapshot, false, 1_000)).toContain("newer message");
	expect(input("key").preventDefault).not.toHaveBeenCalled();
	expect(control.human).toBe(true);
	expect(await control.run(snapshot, false, 3_000)).toContain("Paused");

	control.end();
	expect(await control.run(snapshot, false, 4_000)).toContain(
		"ended your access",
	);
});

test("a remembered share waits for a fresh request and leaves protected input with the person", async () => {
	setSystemTime(2_000);
	const { control, selectSecret, ask } = tab(1_500);
	expect(await control.run(snapshot, false, 1_000)).toContain("Paused");

	selectSecret(true);
	expect(await control.run(snapshot, false, 2_000)).toContain(
		"password, code or card field",
	);
	expect(control.human).toBe(true);
	selectSecret(false);
	ask(true);
	expect(await control.run(snapshot, false, 2_000)).toContain("Paused");
	expect(control.human).toBe(true);
	ask(false);
	expect(await control.run(snapshot, false, 2_000)).toBe("Snapshot read");
	expect(control.human).toBe(false);
	control.end();
});
