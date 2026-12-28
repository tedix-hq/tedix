/**
 * What Cloudflare's Live View cannot do for the person in control.
 *
 * It is a picture of the page that understands a mouse and a hardware keyboard
 * only: tapping a field in it opens no phone keyboard, and a swipe does not
 * scroll. It also never shrinks a page that is larger than its room, but cuts
 * it off. This types, scrolls and sizes the page over the same connection the
 * Live View uses, straight from the person's browser, so what they type never
 * passes through Tedix. The person also takes the page, or part of it, into
 * their message this way. No tool or tedi can reach it, and the page scripts
 * are fixed.
 */
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import {
	askAbout,
	type AskArea,
	type AskFile,
	type AskKind,
	type AskLook,
	type AskPoint,
	elementAt,
	pickElement,
	rememberAskFrame,
} from "@tedix/api-contract/utils/browser-ask";

/** What the page's focused element takes. A frame of another site is unknown. */
export type PageField = "text" | "password" | "unknown" | "none";

type Page = {
	visible: boolean;
	field: PageField;
	width: number;
	height: number;
};

const NO_ANSWER = "The page did not answer";

function isPage(value: unknown): value is Page {
	return (
		isRecord(value) &&
		typeof value.visible === "boolean" &&
		typeof value.width === "number" &&
		typeof value.height === "number"
	);
}

type Send = (
	method: string,
	params?: Record<string, unknown>,
	sessionId?: string,
) => Promise<Record<string, unknown>>;

/** The page held still while the person chooses an element in it. */
export type ElementChoice = {
	/** A picture of the visible page, as an address for an image. */
	picture: string;
	/** The page's size, which `outline` answers in. */
	width: number;
	height: number;
	outline: (point: AskPoint) => Promise<AskArea | null>;
	/**
	 * The element the picture shows at this place, or null when the page no
	 * longer has it. With `asItIs`, whatever is at this place now.
	 */
	pick: (
		point: AskPoint,
		asItIs?: boolean,
	) => Promise<AskFile[] | string | null>;
};

const TIMEOUT_MS = 6_000;
/** The Live View's own margins, tab strip and address bar around the page. */
const LIVE_VIEW_FRAME = { width: 32, height: 110 };
/** Less room than this, e.g. above a keyboard in landscape, keeps the last size. */
const SMALLEST_PAGE = { width: 200, height: 100 };

/** The page size that fills a Live View of this size, if it has the room. */
export function pageSizeForLiveView(viewWidth: number, viewHeight: number) {
	const width = Math.round(viewWidth - LIVE_VIEW_FRAME.width);
	const height = Math.round(viewHeight - LIVE_VIEW_FRAME.height);
	return width < SMALLEST_PAGE.width || height < SMALLEST_PAGE.height
		? null
		: { width, height };
}

const READ_PAGE = `(() => {
	let e = document.activeElement;
	for (;;) {
		const inner = e?.shadowRoot?.activeElement ?? e?.contentDocument?.activeElement;
		if (!inner) break;
		e = inner;
	}
	const buttons = ["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color"];
	const field = /^I?FRAME$/.test(e?.tagName) ? "unknown"
		: e?.tagName === "INPUT" ? (e.type === "password" ? "password" : buttons.includes(e.type) ? "none" : "text")
		: e?.tagName === "TEXTAREA" || e?.isContentEditable ? "text" : "none";
	return { visible: document.visibilityState === "visible", field, width: innerWidth, height: innerHeight };
})()`;

const LARGEST_PICTURE = 1024;

/** Cuts the element out of a picture of the page, without its hidden fields. */
async function cutOut(picture: string, look: AskLook, area: AskArea) {
	const image = new Image();
	image.src = picture;
	await image.decode();
	const taken = image.naturalWidth / look.width;
	const scale = Math.min(
		taken,
		LARGEST_PICTURE / Math.max(area.width, area.height),
	);
	const canvas = document.createElement("canvas");
	canvas.width = Math.max(1, Math.round(area.width * scale));
	canvas.height = Math.max(1, Math.round(area.height * scale));
	const context = canvas.getContext("2d");
	if (!context) return undefined;
	context.drawImage(
		image,
		area.x * taken,
		area.y * taken,
		area.width * taken,
		area.height * taken,
		0,
		0,
		canvas.width,
		canvas.height,
	);
	for (const { x, y, width, height } of look.hidden)
		context.fillRect(
			(x - area.x) * scale - 1,
			(y - area.y) * scale - 1,
			width * scale + 2,
			height * scale + 2,
		);
	return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
}

/** The whole browser's connection behind a Live View address. */
export function browserSocketUrl(viewUrl: string): string | null {
	const target = new URL(viewUrl).searchParams.get("wss");
	const url = URL.parse(`wss://${target?.replace(/^wss?:\/\//, "")}`);
	if (!target || url?.hostname !== "live.browser.run" || url.port) return null;
	url.pathname = url.pathname.replace(/\/page\/[^/]+$/, "");
	return url.href;
}

async function connect(viewUrl: string) {
	const url = browserSocketUrl(viewUrl);
	if (!url) throw new Error("No browser connection");
	const socket = new WebSocket(url);
	const waiting = new Map<number, (reply: Record<string, any>) => void>();
	let lastId = 0;
	socket.addEventListener("message", (event) => {
		const reply = JSON.parse(String(event.data));
		waiting.get(reply.id)?.(reply);
	});
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.close();
			reject(new Error("The browser did not answer"));
		}, TIMEOUT_MS);
		socket.addEventListener("open", () => {
			clearTimeout(timer);
			resolve();
		});
		socket.addEventListener("close", () => {
			clearTimeout(timer);
			reject(new Error("The browser connection closed"));
			for (const answer of waiting.values()) answer({ error: true });
		});
	});
	const send: Send = (method, params = {}, sessionId) =>
		new Promise((resolve, reject) => {
			const id = ++lastId;
			const settle = (reply: Record<string, any>) => {
				clearTimeout(timer);
				waiting.delete(id);
				if (reply.error) reject(new Error(`${method} failed`));
				else resolve(reply.result);
			};
			const timer = setTimeout(() => settle({ error: true }), TIMEOUT_MS);
			waiting.set(id, settle);
			socket.send(JSON.stringify({ id, method, params, sessionId }));
		});
	return { socket, send };
}

export function createCloudBrowserPageInput(
	/** A fresh Live View address; its key opens connections for a minute only. */
	getViewUrl: () => Promise<string>,
) {
	let connection: ReturnType<typeof connect> | undefined;
	let generation = 0;

	function connected() {
		const previous = connection;
		const mine = generation;
		const next = (async () => {
			const current = await previous?.catch(() => undefined);
			if (current?.socket.readyState === WebSocket.OPEN) return current;
			const opened = await connect(await getViewUrl());
			if (mine === generation) return opened;
			opened.socket.close();
			throw new Error("The person is no longer in control");
		})();
		connection = next;
		return next;
	}

	/** Runs `act` on the tab the Live View shows. */
	async function onShownPage<T>(
		act: (page: Page, send: Send) => Promise<T>,
	): Promise<T> {
		const { send } = await connected();
		const { targetInfos } = await send("Target.getTargets");
		const targets = Array.isArray(targetInfos) ? targetInfos : [];
		const pages = await Promise.all(
			targets
				.filter((target) => asRecord(target)?.type === "page")
				.map(async ({ targetId }) => {
					const { sessionId } = await send("Target.attachToTarget", {
						targetId,
						flatten: true,
					});
					if (typeof sessionId !== "string") throw new Error(NO_ANSWER);
					const answer = await send(
						"Runtime.evaluate",
						{ expression: READ_PAGE, returnByValue: true },
						sessionId,
					).catch(() => undefined);
					const page = asRecord(answer?.result)?.value;
					return { sessionId, page: isPage(page) ? page : undefined };
				}),
		);
		try {
			const shown = pages.find(({ page }) => page?.visible);
			if (!shown?.page) throw new Error(NO_ANSWER);
			return await act(shown.page, (method, params) =>
				send(method, params, shown.sessionId),
			);
		} finally {
			for (const { sessionId } of pages)
				void send("Target.detachFromTarget", { sessionId }).catch(() => {});
		}
	}

	async function press(
		send: Send,
		key: { key: string; windowsVirtualKeyCode: number; text?: string },
	) {
		await send("Input.dispatchKeyEvent", {
			type: key.text ? "keyDown" : "rawKeyDown",
			code: key.key,
			...key,
		});
		await send("Input.dispatchKeyEvent", {
			type: "keyUp",
			code: key.key,
			...key,
			text: undefined,
		});
	}

	return {
		/** What the field the person tapped takes. */
		field: () => onShownPage(async ({ field }) => field),
		/** Types into the tapped field; does nothing while there is none. */
		type: (text: string) =>
			onShownPage(async ({ field }, send) => {
				if (field !== "none") await send("Input.insertText", { text });
				return field;
			}),
		enter: () =>
			onShownPage((_, send) =>
				press(send, { key: "Enter", windowsVirtualKeyCode: 13, text: "\r" }),
			),
		/** Empties the tapped field. */
		clear: () =>
			onShownPage(async ({ field }, send) => {
				if (field === "none") return field;
				await send("Input.dispatchKeyEvent", {
					type: "rawKeyDown",
					commands: ["selectAll"],
				});
				await press(send, { key: "Backspace", windowsVirtualKeyCode: 8 });
				return field;
			}),
		scroll: (direction: "up" | "down") =>
			onShownPage(async ({ width, height }, send) => {
				await send("Input.dispatchMouseEvent", {
					type: "mouseWheel",
					x: Math.round(width / 2),
					y: Math.round(height / 2),
					deltaX: 0,
					deltaY: Math.round(height * 0.75) * (direction === "up" ? -1 : 1),
				});
			}),
		/** The page or the person's selection for their message. */
		ask: (kind: AskKind) => onShownPage((_, send) => askAbout(send, kind)),
		/** Lets the person choose an element until `use` is done. */
		chooseElement: <T>(use: (choice: ElementChoice) => Promise<T>) =>
			onShownPage(async ({ width, height }, send) => {
				const takePicture = async () => {
					const { data } = await send("Page.captureScreenshot", {
						format: "jpeg",
						quality: 85,
					});
					return `data:image/jpeg;base64,${String(data)}`;
				};
				const frame = await rememberAskFrame(send);
				const picture = await takePicture();
				return use({
					picture,
					width,
					height,
					outline: (point) => elementAt(send, point),
					pick: (point, asItIs) =>
						pickElement(
							send,
							point,
							async (look, area) => cutOut(await takePicture(), look, area),
							asItIs ? undefined : frame,
						),
				});
			}),
		/** Sizes the page to a Live View of this size, so all of it shows. */
		fit: (viewWidth: number, viewHeight: number) =>
			onShownPage(async (page, send) => {
				const size = pageSizeForLiveView(viewWidth, viewHeight);
				if (!size) return;
				const { width, height } = size;
				if (width === page.width && height === page.height) return;
				const { windowId, bounds: answer } = await send(
					"Browser.getWindowForTarget",
				);
				const bounds = asRecord(answer);
				if (
					typeof bounds?.width !== "number" ||
					typeof bounds.height !== "number"
				)
					throw new Error(NO_ANSWER);
				// The window is larger than its page by the browser's own frame.
				await send("Browser.setWindowBounds", {
					windowId,
					bounds: {
						width: bounds.width + width - page.width,
						height: bounds.height + height - page.height,
					},
				});
			}),
		/** Ends the connection; the next action opens a new one. */
		close() {
			generation++;
			void connection?.then(({ socket }) => socket.close()).catch(() => {});
			connection = undefined;
		},
	};
}

export type CloudBrowserPageInput = ReturnType<
	typeof createCloudBrowserPageInput
>;
