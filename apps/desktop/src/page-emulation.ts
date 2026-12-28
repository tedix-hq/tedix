import { holdDebugger, releaseDebugger } from "./page-debugger";

type Size = { width: number; height: number };
export type Device = Size & { name: string; kind: "Phone" | "Tablet" };
export type Appearance = "system" | "light" | "dark";

/** Portrait page sizes, as Chrome's own developer tools list them. */
export const devices: Device[] = [
	{ kind: "Phone", name: "iPhone SE", width: 375, height: 667 },
	{ kind: "Phone", name: "iPhone XR", width: 414, height: 896 },
	{ kind: "Phone", name: "iPhone 12 Pro", width: 390, height: 844 },
	{ kind: "Phone", name: "iPhone 14 Pro Max", width: 430, height: 932 },
	{ kind: "Phone", name: "Pixel 7", width: 412, height: 915 },
	{ kind: "Phone", name: "Galaxy S8+", width: 360, height: 740 },
	{ kind: "Phone", name: "Galaxy S20 Ultra", width: 412, height: 915 },
	{ kind: "Tablet", name: "iPad Mini", width: 768, height: 1024 },
	{ kind: "Tablet", name: "iPad Air", width: 820, height: 1180 },
	{ kind: "Tablet", name: "iPad Pro", width: 1024, height: 1366 },
	{ kind: "Tablet", name: "Surface Pro 7", width: 912, height: 1368 },
];

/**
 * Shows one page at a device's size or in a chosen appearance. Chromium keeps
 * both while the debugger session lasts, also after the page navigates and
 * beside open DevTools.
 */
export function emulatePage(page: Electron.WebContents) {
	let size: Size | null = null;
	let scale = 1;
	let mobile = true;
	let appearance: Appearance = "system";
	const user = {};
	function send(method: string, params: object = {}) {
		if (page.isDestroyed()) return;
		holdDebugger(page, user);
		void page.debugger.sendCommand(method, params).catch(() => {});
	}
	function release() {
		if (!size && appearance === "system") releaseDebugger(page, user);
	}
	function sendAppearance() {
		send("Emulation.setEmulatedMedia", {
			features: [
				{
					name: "prefers-color-scheme",
					value: appearance === "system" ? "" : appearance,
				},
			],
		});
	}
	/**
	 * DevTools clears the appearance a moment after it opens, closes or follows
	 * a page load, and no event says when. Sending it again changes nothing else.
	 */
	function keepAppearance() {
		for (const delay of [0, 50, 150, 400, 1000, 2000])
			setTimeout(() => {
				if (appearance !== "system") sendAppearance();
			}, delay);
	}
	page.on("devtools-opened", keepAppearance);
	page.on("devtools-closed", keepAppearance);
	page.on("did-navigate", () => {
		if (page.isDevToolsOpened()) keepAppearance();
	});
	return {
		get appearance() {
			return appearance;
		},
		setAppearance(next: Appearance) {
			appearance = next;
			sendAppearance();
			release();
		},
		/**
		 * Clearing the profile's cache leaves the copies in the page's own
		 * process, so a reload would still show an old script.
		 */
		dropMemoryCache() {
			send("Network.setCacheDisabled", { cacheDisabled: true });
			send("Network.setCacheDisabled", { cacheDisabled: false });
			release();
		},
		/**
		 * Shows the page at this size, drawn smaller by `nextScale` to fit. A
		 * device lays the page out as a phone would; a mini player does not.
		 */
		setSize(next: Size | null, nextScale = 1, asDevice = true) {
			if (
				next?.width === size?.width &&
				next?.height === size?.height &&
				nextScale === scale &&
				asDevice === mobile
			)
				return;
			size = next && { width: next.width, height: next.height };
			scale = nextScale;
			mobile = asDevice;
			if (size)
				send("Emulation.setDeviceMetricsOverride", {
					...size,
					deviceScaleFactor: 0,
					mobile,
					scale,
					// The frame keeps its own size. Otherwise each page load paints the
					// page at the full device size, past the frame.
					dontSetVisibleSize: true,
				});
			else send("Emulation.clearDeviceMetricsOverride");
			release();
		},
	};
}

/**
 * In the mini player the page keeps the width it had in the panel and is drawn
 * smaller, so it looks the same and a tedi at work in it sees no other layout.
 */
export function pageInMini(emulation: ReturnType<typeof emulatePage>) {
	let width = 560;
	return (area: Electron.Rectangle, mini: boolean) => {
		if (!mini || !area.width || !area.height) {
			if (area.width) width = area.width;
			emulation.setSize(null);
			return area;
		}
		const scale = Math.min(1, area.width / width);
		emulation.setSize(
			{
				width: Math.round(area.width / scale),
				height: Math.round(area.height / scale),
			},
			scale,
			false,
		);
		return area;
	};
}
