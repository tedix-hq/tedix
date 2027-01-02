import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import { EventEmitter } from "node:events";

mock.module("electron", () => ({ nativeImage: {} }));
const { controlPage } = await import("./browser-control");

const origin = "https://example.test";
const snapshot = { action: "snapshot", tab: "shared" } as const;

function tab(
	startWithPersonAt?: number,
	publicSites?: true,
	background = false,
) {
	let attached = false;
	let selectedSecret = false;
	let asking = false;
	let address = origin;
	let loading = false;
	const readPage = mock((_code: string) => "Snapshot read");
	const page = Object.assign(new EventEmitter(), {
		getURL: () => address,
		isLoadingMainFrame: () => loading,
		async loadURL(url: string) {
			page.emit("did-start-navigation", { isMainFrame: true });
			address = url;
		},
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
		executeJavaScriptInIsolatedWorld: async (
			world: number,
			[supplied]: { code: string }[],
		) => (world === 102 ? selectedSecret : readPage(supplied!.code)),
	});
	const control = controlPage(page as unknown as Electron.WebContents, origin, {
		shared: true,
		publicSites,
		background,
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
		page,
		address: page.getURL,
		input,
		readPage,
		load: (next = true) => (loading = next),
		selectSecret: (next: boolean) => (selectedSecret = next),
		ask: (next: boolean) => (asking = next),
	};
}

afterEach(() => setSystemTime());

test("a shared-tab click returns the page after the click, with its new targets", async () => {
	const { control, readPage } = tab();
	const next = { target: "12", label: "Next" };
	let changed = false;
	readPage.mockImplementation((code) => {
		if (code.includes('{"action":"snapshot","tab":"shared"}')) {
			expect(changed).toBe(true);
			return JSON.stringify({ origin, text: "Page two", controls: [next] });
		}
		if (code.includes('"phase":"act"')) {
			setTimeout(() => (changed = true), 25);
			return "Clicked";
		}
		return "Aim";
	});

	const result = await control.run({
		action: "click",
		tab: "shared",
		target: "11",
	});
	expect(JSON.parse(result)).toEqual({
		result: "Clicked",
		origin,
		text: "Page two",
		controls: [next],
	});
});

test("a shared-tab click returns its plain result while navigation is loading", async () => {
	const { control, load, readPage } = tab();
	readPage.mockImplementation((code) => {
		if (code.includes('"phase":"aim"')) return "Aim";
		load();
		return "Clicked";
	});
	const result = await control.run({
		action: "click",
		tab: "shared",
		target: "11",
	});
	expect(result).toBe("Clicked");
	expect(readPage).toHaveBeenCalledTimes(2);
});

test("only a protected agent tab can change sites, and human control still pauses it", async () => {
	const next = {
		action: "navigate",
		tab: "opened",
		url: "https://example.org",
	} as const;
	const manual = tab();
	expect(await manual.control.run(next)).toContain("approved site");
	expect(manual.address()).toBe(origin);

	const opened = tab(undefined, true);
	expect(await opened.control.run(next)).toContain("Take a fresh snapshot");
	expect(opened.address()).toBe(next.url);
	expect(await opened.control.run(snapshot)).toBe("Snapshot read");
	for (const url of ["https://127.0.0.1", "https://os.tedix.dev"]) {
		await opened.control.run({ ...next, url });
		expect(opened.address()).toBe(next.url);
	}
	opened.control.transfer();
	expect(await opened.control.run({ ...next, url: origin })).toContain(
		"Paused",
	);
	expect(opened.address()).toBe(next.url);
});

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

test("a background snapshot waits for a feed to render without showing the tab", async () => {
	const { control, readPage } = tab(undefined, true, true);
	const readable = JSON.stringify({ text: "Feed author", controls: [] });
	readPage
		.mockReturnValueOnce(JSON.stringify({ text: "", controls: [] }))
		.mockReturnValueOnce(readable);
	expect(await control.run(snapshot)).toBe(readable);
});

test("Stop fences a background snapshot that is waiting for content", async () => {
	const { control, readPage } = tab(undefined, true, true);
	readPage.mockImplementation(() => {
		control.end();
		return JSON.stringify({ text: "", controls: [] });
	});
	expect(await control.run(snapshot)).toContain("ended your access");
	expect(readPage).toHaveBeenCalledTimes(1);
});

test("background snapshots distinguish a not-found route, HTTP errors, and browser failures", async () => {
	const { control, page, readPage, load } = tab(undefined, true, true);
	const site = "https://www.linkedin.com";
	await page.loadURL(`${site}/404/`);
	page.emit("did-navigate", {}, page.getURL(), 200);
	const notFound = await control.run(snapshot);
	expect(notFound).toContain("www.linkedin.com/404/");
	expect(notFound).not.toContain("HTTP");

	await page.loadURL(`${site}/feed/`);
	page.emit("did-navigate", {}, page.getURL(), 503);
	load();
	expect(control.loadIssue()).toContain("HTTP 503");
	expect(await control.run(snapshot)).toContain("HTTP 503");

	page.emit("did-fail-load", {}, -2, "ERR_FAILED", page.getURL(), true);
	expect(await control.run(snapshot)).toContain("browser could not load");
	expect(readPage).not.toHaveBeenCalled();

	await page.loadURL(`${site}/feed/`);
	page.emit("did-navigate", {}, page.getURL(), 200);
	load(false);
	expect(await control.run(snapshot)).toBe("Snapshot read");
});
