import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, dialog } from "electron";
import {
	BrowserCallSchema,
	browserSocketName,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import { openBrowserWindow } from "./browser-window";
import { isOsPage } from "./navigation";

export function startDesktopBrowser(
	state: {
		mainWindow?: BrowserWindow;
		os?: Electron.WebContentsView;
		settingsView?: Electron.WebContentsView;
	},
	log: (message: string) => void,
) {
	const path = join(homedir(), browserSocketName);
	const tabs = new Map<
		string,
		{
			organization: string;
			chat: string;
			tedi: string;
			browser: Awaited<ReturnType<typeof openBrowserWindow>>;
		}
	>();
	// Only the newest tab occupies the slot. The OS learns only whether any exist.
	let timer: ReturnType<typeof setTimeout> | undefined;
	async function layout() {
		const parent = state.mainWindow;
		const view = state.os;
		const contents = view?.webContents;
		const live = tabs.size > 0;
		let slot: Electron.Rectangle | null = null;
		if (
			parent &&
			!parent.isDestroyed() &&
			view &&
			contents &&
			!contents.isDestroyed() &&
			isOsPage(contents.getURL())
		) {
			const zoom = contents.getZoomFactor();
			const rect = (await contents
				.executeJavaScript(`(() => {
				document.documentElement.toggleAttribute("data-tedix-desktop-browser", ${live});
				const el = document.querySelector("[data-tedix-desktop-browser-slot]");
				if (!el?.checkVisibility() || document.visibilityState !== "visible") return null;
				const {x,y,width,height} = el.getBoundingClientRect();
				if (!el.contains(document.elementFromPoint(x+width/2,y+height/2))) return null;
				return {x,y,width,height};
				})()`)
				.catch(() => null)) as Electron.Rectangle | null;
			if (
				rect &&
				!parent.isDestroyed() &&
				!contents.isDestroyed() &&
				view === state.os &&
				!state.settingsView?.getVisible() &&
				zoom === contents.getZoomFactor()
			) {
				const area = view.getBounds();
				const screen = parent.getContentBounds();
				const x = Math.round(rect.x * zoom),
					y = Math.round(rect.y * zoom);
				const width = Math.round(rect.width * zoom),
					height = Math.round(rect.height * zoom);
				if (
					x >= 0 &&
					y >= 0 &&
					width >= 240 &&
					height >= 120 &&
					x + width <= area.width + 1 &&
					y + height <= area.height + 1
				)
					slot = {
						x: screen.x + area.x + x,
						y: screen.y + area.y + y,
						width,
						height,
					};
			}
		}
		const latest = Array.from(tabs.values()).at(-1);
		for (const tab of tabs.values())
			tab.browser.place(tab === latest ? slot : null);
		timer = tabs.size || live ? setTimeout(layout, 120) : undefined;
	}
	let opening = false;
	async function handle(input: unknown, signal: AbortSignal) {
		const {
			organization,
			chat,
			requestedBy: { id: tedi },
			request,
		} = BrowserCallSchema.parse(input);
		if (request.action !== "open") {
			const tab = tabs.get(request.tab);
			if (
				!tab ||
				tab.chat !== chat ||
				tab.organization !== organization ||
				tab.tedi !== tedi
			)
				throw Error();
			return tab.browser.run(request);
		}
		const parent = state.mainWindow;
		if (!parent?.isVisible() || opening || tabs.size >= 4)
			return "Open Tedix Desktop and close any unused browser tabs first.";
		opening = true;
		try {
			const origin = new URL(request.url).origin;
			const answer = await dialog.showMessageBox(parent, {
				type: "question",
				message: "Allow this Tedi to use a browser tab?",
				detail: `${tedi} in ${organization} can read visible text, click and type on ${origin} for up to 30 minutes. Take control before signing in. Handing back shares visible page content with the Tedi.\n\nA private tab starts signed out and forgets everything when it closes. A tab with saved sign-ins keeps you signed in on this Mac, so the Tedi acts on ${origin} as you.`,
				buttons: ["Cancel", "Allow private tab", "Allow with saved sign-ins"],
				cancelId: 0,
				defaultId: 0,
				signal,
			});
			if (answer.response === 0 || signal.aborted || parent.isDestroyed())
				return "Permission declined";
			const tab = randomUUID();
			const browser = await openBrowserWindow(
				parent,
				request.url,
				() => tabs.delete(tab),
				answer.response === 2,
			);
			if (signal.aborted) {
				browser.close();
				throw Error();
			}
			tabs.set(tab, { organization, chat, tedi, browser });
			if (!timer) timer = setTimeout(layout, 0);
			return JSON.stringify({ tab, origin });
		} finally {
			opening = false;
		}
	}
	const server = createServer((socket) => {
		const abort = new AbortController();
		socket.once("close", () => abort.abort());
		socket.on("error", () => socket.destroy());
		// A person needs time to read the dialog and answer it.
		socket.setTimeout(120000, () => socket.destroy());
		let buffer = "";
		socket.setEncoding("utf8").on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > 20000) {
				socket.destroy();
				return;
			}
			if (!buffer.includes("\n")) return;
			socket.pause();
			void Promise.resolve()
				.then(() => handle(JSON.parse(buffer), abort.signal))
				.then(
					(result) => socket.end(JSON.stringify({ result })),
					() =>
						socket.end(
							JSON.stringify({
								error: "Browser tab unavailable or request invalid",
							}),
						),
				);
		});
	});
	const unavailable = () => log("Desktop browser unavailable");
	server.on("error", unavailable);
	try {
		// The stable app holds the single-instance lock before starting this listener.
		const stale = lstatSync(path, { throwIfNoEntry: false });
		if (stale) {
			if (!stale.isSocket() || stale.uid !== process.getuid?.())
				return unavailable();
			unlinkSync(path);
		}
		server.listen(path, () => {
			try {
				chmodSync(path, 0o600);
			} catch {
				server.close();
				unavailable();
			}
		});
		app.once("will-quit", () => {
			server.close();
			for (const tab of tabs.values()) tab.browser.close();
		});
	} catch {
		unavailable();
	}
}
