import { execFile, spawn } from "node:child_process";
import { join } from "node:path";

/** Pictures of the display without some windows: native/mac-screen. */

/** For debugging: the pictures also show Tedix's panel, markers and drawing. */
export const showOwnWindows = () =>
	process.env.TEDIX_CONTROL_MAC_SHOW_OWN === "1";

/** `app:com.apple.mail` stays the same, `window:123` lasts for this session. */
export type HiddenKey = `app:${string}` | `window:${number}`;
export type Hidden = Map<HiddenKey, string>;

interface OpenWindow {
	window: number;
	app: string;
	title: string;
	bundle: string;
}

/** Apps first, then single windows of apps that have several. */
export function hideable(windows: OpenWindow[]): Hidden {
	const found: Hidden = new Map();
	for (const { app, bundle } of windows)
		if (bundle && app) found.set(`app:${bundle}`, app);
	for (const { window, app, title, bundle } of windows)
		if (
			title &&
			(!bundle || windows.filter((one) => one.bundle === bundle).length > 1)
		)
			found.set(`window:${window}`, `${title.slice(0, 60)} · ${app}`);
	return found;
}

/** Saved apps. Anything else in the file is ignored. */
export function savedHidden(value: unknown): Hidden {
	return new Map(
		(Array.isArray(value) ? value : []).filter(
			(one): one is [HiddenKey, string] =>
				Array.isArray(one) &&
				/^app:[\w.-]{1,200}$/.test(String(one[0])) &&
				typeof one[1] === "string" &&
				one[1].length <= 200,
		),
	);
}

/** Splits what the helper writes into its parts. Empty: nothing changed. */
export function readPictures(receive: (picture: Uint8Array) => void) {
	let rest = Buffer.alloc(0);
	return (chunk: Buffer) => {
		rest = Buffer.concat([rest, chunk]);
		while (rest.length >= 4) {
			const end = 4 + rest.readUInt32BE(0);
			if (rest.length < end) return;
			receive(new Uint8Array(rest.subarray(4, end)));
			rest = rest.subarray(end);
		}
	};
}

export function macScreen(root: string) {
	const helper = join(
		root.replace(/\.asar$/, ".asar.unpacked"),
		"out",
		"mac-screen",
		process.arch,
	);
	const left = (hidden: Hidden) => {
		const values = (kind: string) =>
			[...hidden.keys()]
				.filter((key) => key.startsWith(kind))
				.map((key) => key.slice(kind.length));
		return { apps: values("app:"), windows: values("window:").map(Number) };
	};
	function run(
		args: string[],
		input: object,
		receive: (part: Uint8Array) => void,
		ended: () => void,
		signal: AbortSignal,
	) {
		const child = spawn(helper, args, {
			stdio: ["pipe", "pipe", "ignore"],
			signal,
		});
		child.stdin.on("error", () => {});
		child.stdin.write(`${JSON.stringify(input)}\n`);
		child.stdout.on("data", readPictures(receive));
		child.on("error", () => {});
		child.once("close", () => {
			if (!signal.aborted) ended();
		});
	}
	const visibleWindows = (signal: AbortSignal) =>
		new Promise<OpenWindow[]>((resolve, reject) => {
			execFile(helper, ["list"], { signal, timeout: 4000 }, (error, out) => {
				if (error) return reject(error);
				resolve(JSON.parse(out) as OpenWindow[]);
			});
		});
	return {
		visibleWindows,
		windows: async (signal: AbortSignal) =>
			hideable(await visibleWindows(signal)),
		/** Ends with `signal`. `ended` runs if it ends by itself. */
		stream: (
			display: number,
			hidden: Hidden,
			receive: (picture: Uint8Array) => void,
			ended: () => void,
			signal: AbortSignal,
		) =>
			run(
				["stream", String(display)],
				{ ...left(hidden), ...(showOwnWindows() ? {} : { own: process.pid }) },
				receive,
				ended,
				signal,
			),
		/** What the Mac plays, or one app: 16-bit mono at 24 kHz. Not Tedix. */
		sound: (
			hidden: Hidden,
			only: number,
			receive: (part: Uint8Array) => void,
			ended: () => void,
			signal: AbortSignal,
		) =>
			run(
				["sound"],
				{ ...left(hidden), own: process.pid, ...(only ? { only } : {}) },
				receive,
				ended,
				signal,
			),
	};
}
