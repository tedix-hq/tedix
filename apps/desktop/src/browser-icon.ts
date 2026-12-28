import { isLocalHost, personBrowserUrl } from "./browser-surface";

const SIDE = 32;
const MAX_SOURCE_BYTES = 100_000;
/** A 32 × 32 PNG stays below this, whatever it shows. */
const MAX_ICON_CHARS = 6_000;
const MAX_CANDIDATES = 4;
const FETCH_MS = 5_000;
const DRAW_MS = 5_000;
const PNG_START = "data:image/png;base64,";

/** Runs in an isolated world of the page: its own process decodes its icon. */
async function drawIcon(source: string, type: string, side: number) {
	const canvas = new OffscreenCanvas(side, side);
	const context = canvas.getContext("2d")!;
	let image: ImageBitmap | HTMLImageElement;
	let width: number;
	let height: number;
	if (type === "image/svg+xml") {
		image = new Image(side, side);
		image.src = `data:${type};base64,${source}`;
		await image.decode();
		width = image.naturalWidth || side;
		height = image.naturalHeight || side;
	} else {
		const bytes = Uint8Array.from(atob(source), (char) => char.charCodeAt(0));
		image = await createImageBitmap(new Blob([bytes], { type }));
		({ width, height } = image);
	}
	const scale = Math.min(side / width, side / height);
	context.imageSmoothingQuality = "high";
	context.drawImage(
		image,
		(side - width * scale) / 2,
		(side - height * scale) / 2,
		width * scale,
		height * scale,
	);
	const png = await canvas.convertToBlob({ type: "image/png" });
	let text = "";
	for (const byte of new Uint8Array(await png.arrayBuffer()))
		text += String.fromCharCode(byte);
	return `data:image/png;base64,${btoa(text)}`;
}

/** Only a small PNG of exactly this size leaves the page, never its address. */
export function checkedIcon(value: unknown) {
	if (
		typeof value !== "string" ||
		value.length > MAX_ICON_CHARS ||
		!value.startsWith(PNG_START) ||
		!/^[A-Za-z\d+/]+={0,2}$/.test(value.slice(PNG_START.length))
	)
		return null;
	const bytes = Buffer.from(value.slice(PNG_START.length), "base64");
	return bytes.length > 24 &&
		bytes.subarray(0, 8).equals(Buffer.from("\x89PNG\r\n\x1a\n", "latin1")) &&
		bytes.readUInt32BE(16) === SIDE &&
		bytes.readUInt32BE(20) === SIDE
		? value
		: null;
}

async function readIcon(response: Response) {
	const parts: Uint8Array[] = [];
	let size = 0;
	for await (const part of response.body ?? []) {
		size += part.length;
		// Leaving the loop cancels the rest of the download.
		if (size > MAX_SOURCE_BYTES) return null;
		parts.push(part);
	}
	return Buffer.concat(parts);
}

/** The icon of the site a tab shows, for its tab in Tedix OS. */
export function pageIcon(page: Electron.WebContents) {
	let icon: string | null = null;
	let origin = "";
	let latest: AbortController | undefined;

	async function load(address: string, signal: AbortSignal) {
		const site = personBrowserUrl(page.getURL());
		if (!site) return null;
		let response: Response;
		if (/^data:image\//i.test(address)) {
			if (address.length > 2 * MAX_SOURCE_BYTES) return null;
			response = await fetch(address, { signal });
		} else {
			const url = personBrowserUrl(address);
			// A site on the web has no business with servers on this Mac.
			if (!url || (isLocalHost(url.hostname) && !isLocalHost(site.hostname)))
				return null;
			response = await page.session.fetch(url.href, {
				credentials: url.origin === site.origin ? "include" : "omit",
				redirect: "error",
				signal,
			});
		}
		const type = response.headers.get("content-type")?.split(";")[0]?.trim();
		if (!response.ok || !type?.startsWith("image/")) {
			await response.body?.cancel();
			return null;
		}
		const source = await readIcon(response);
		if (!source?.length || signal.aborted || page.isDestroyed()) return null;
		return checkedIcon(
			await Promise.race([
				page.executeJavaScriptInIsolatedWorld(103, [
					{
						code: `(${drawIcon.toString()})(${JSON.stringify(source.toString("base64"))},${JSON.stringify(type)},${SIDE})`,
					},
				]),
				new Promise((resolve) => setTimeout(resolve, DRAW_MS, null)),
			]),
		);
	}
	page.on("did-navigate", () => {
		const next = URL.parse(page.getURL())?.origin ?? "";
		if (next === origin) return;
		origin = next;
		latest?.abort();
		icon = null;
	});
	page.on("page-favicon-updated", (_event, addresses) => {
		latest?.abort();
		const mine = new AbortController();
		latest = mine;
		const signal = AbortSignal.any([
			mine.signal,
			AbortSignal.timeout(FETCH_MS),
		]);
		void (async () => {
			let found: string | null = null;
			for (const address of addresses.slice(0, MAX_CANDIDATES)) {
				found = await load(address, signal).catch(() => null);
				if (found || signal.aborted) break;
			}
			if (!mine.signal.aborted) icon = found;
		})();
	});
	page.once("destroyed", () => latest?.abort());
	return {
		get current() {
			return icon;
		},
	};
}
