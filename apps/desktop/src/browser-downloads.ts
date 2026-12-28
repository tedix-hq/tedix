import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	WORKSPACE_FILE_MAX_BYTES,
	type WorkspaceFileSource,
} from "@tedix/api-contract/schemas/workspace-files";
import { app, shell } from "electron";
import { icons } from "./browser-chrome";
import {
	holdsProgram,
	isRefusedType,
	safeFileName,
} from "./browser-download-types";
import { saveInDownloads } from "./downloads-folder";
import { saveInWorkspaceFiles, type WorkspaceFiles } from "./workspace-files";

const LINK = "https://controls.invalid/download";
/** What a page may have open at once, so that it cannot fill the disk. */
const MAX_OPEN = 5;
const START_MS = 15_000;
/** Shorter than the caller waits for an answer. */
const FINISH_MS = 80_000;
const PROGRAMS = "Tedix does not save apps, installers or scripts.";
const TOO_LARGE = `Files can have up to ${WORKSPACE_FILE_MAX_BYTES / 1024 / 1024} MB here.`;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);

/** The row under the toolbar that says what happens to a download. */
export const downloadRow = `<div class="row" id="download" hidden>
<span class="banner-icon">${icons.download}</span>
<span class="banner-text" id="download-text" role="status"></span>
<a class="action primary" id="download-workspace"><span class="long">Save to workspace Files</span><span class="short">Files</span></a>
<a class="action" id="download-local"><span class="long">Save to Downloads</span><span class="short">Downloads</span></a>
<a class="action" id="download-show">Show in ${process.platform === "darwin" ? "Finder" : "folder"}</a>
<a class="icon" id="download-cancel">${icons.close}</a>
</div>`;

type Download = {
	id: string;
	name: string;
	mimeType: string;
	bytes: number;
	/** Zero while the site does not say. */
	total: number;
	source?: WorkspaceFileSource;
	folder: string;
	path: string;
	item: Electron.DownloadItem;
	abort: AbortController;
	/** The tedi that started it; the person has no say in where it goes. */
	tedi?: string;
	loaded: boolean;
	/** Where it is on its way to; null until the person chooses. */
	to: WorkspaceFiles | "downloads" | null;
	/** It is saved, or never will be. */
	over: boolean;
	/** What came of it. */
	message: string;
	saved?: string;
	result: ReturnType<typeof Promise.withResolvers<string>>;
};
/** Something was refused before there was a download. */
type Shown = Pick<Download, "id" | "name" | "over" | "message"> &
	Partial<Download>;

const starts = new WeakMap<
	Electron.WebContents,
	(item: Electron.DownloadItem) => boolean
>();
/** Refuses every download of a session except those a tab takes. */
export function guardDownloads(session: Electron.Session) {
	session.on("will-download", (event, item, page) => {
		if (!page || !starts.get(page)?.(item)) event.preventDefault();
	});
}

const folders = new Set<string>();
function removeFolder(folder: string) {
	rmSync(folder, { recursive: true, force: true });
	folders.delete(folder);
}
function removeFolders() {
	for (const folder of folders) removeFolder(folder);
}

const size = (bytes: number) =>
	bytes < 1e6
		? `${Math.max(1, Math.round(bytes / 1e3))} KB`
		: `${(bytes / 1e6).toFixed(1)} MB`;

/** macOS asks before it opens a file that carries this mark. */
async function quarantine(path: string) {
	if (process.platform !== "darwin") return;
	const time = Math.floor(Date.now() / 1000).toString(16);
	await run("/usr/bin/xattr", [
		"-w",
		"com.apple.quarantine",
		`0081;${time};Tedix;${randomUUID()}`,
		path,
	]);
}

/**
 * The downloads of one tab. A file waits in a private folder without its name
 * until it is saved, and nothing here opens one.
 */
export function tabDownloads(
	page: Electron.WebContents,
	host: {
		/** Runs code in the document that has the download row. */
		update: (code: string) => void;
		/** The row came or went. */
		onRow: () => void;
		/** The tedi that has control now; null while the person does. */
		tedi: () => {
			name: string;
			origin: string;
			/** The Files of its chat's workspace, once that chat was open here. */
			files: WorkspaceFiles | null;
		} | null;
	},
) {
	let downloads: Shown[] = [];
	/** The Files of the workspace on screen. */
	let open: WorkspaceFiles | null = null;
	/** The tedi's download step waits for its file. */
	let expected: ReturnType<
		typeof Promise.withResolvers<Download | string>
	> | null = null;
	/** For the tedi's next step: something it has not heard of yet. */
	let notice = "";
	/** Counts the tedis that lost the tab: none hears of another one's file. */
	let ended = 0;
	let drawn = "";

	const shown = () =>
		// A refusal is the answer to the last click, so it comes first.
		downloads.find((one) => one.over && !one.item) ??
		downloads.find((one) => !one.over && !one.to) ??
		downloads.find((one) => !one.over) ??
		downloads.at(-1);
	function text(one: Shown) {
		if (one.message) return one.message;
		const done = one.loaded
			? size(one.bytes!)
			: one.total
				? `${Math.floor((100 * one.bytes!) / one.total)}%`
				: size(one.bytes!);
		if (!one.to) return `${one.name} · ${done}`;
		const place = one.to === "downloads" ? "Downloads" : "workspace Files";
		const who = one.tedi ? `${one.tedi} is saving` : "Saving";
		return `${who} ${one.name} in ${place}${one.loaded ? "…" : ` · ${done}`}`;
	}
	function render() {
		const one = shown();
		const choose = Boolean(one && !one.over && !one.to);
		const code = `{
			const show = (id, on) => {
				const element = document.querySelector("#download" + id);
				element.hidden = !on;
				if (id) element.href = ${JSON.stringify(`${LINK}?id=${one?.id}&do=`)} + id.slice(1);
			};
			show("", ${Boolean(one)});
			show("-workspace", ${choose && Boolean(open)});
			show("-local", ${choose});
			show("-show", ${Boolean(one?.saved)});
			show("-cancel", true);
			const text = document.querySelector("#download-text");
			text.textContent = text.title = ${JSON.stringify(one ? text(one) : "")};
			const cancel = document.querySelector("#download-cancel");
			cancel.title = cancel.ariaLabel = ${JSON.stringify(one?.over ? "Dismiss" : "Cancel download")};
			document.querySelector("#download-local").classList.toggle("primary", ${!open});
		}`;
		if (code === drawn) return;
		drawn = code;
		host.update(code);
		host.onRow();
	}
	/** Nothing more happens to it; `message` says what came of it. */
	function finish(
		one: Download,
		message: string,
		{ saved, told = message }: { saved?: string; told?: string } = {},
	) {
		if (one.over) return;
		one.over = true;
		one.message = message;
		one.saved = saved;
		one.abort.abort();
		if (!one.loaded) one.item.cancel();
		removeFolder(one.folder);
		if (!one.loaded) {
			// Cancelled as it began, Chromium can make the empty folder once more.
			folders.add(one.folder);
			setTimeout(removeFolder, 1000, one.folder);
		}
		one.result.resolve(told);
		render();
	}
	async function save(one: Download) {
		const { to } = one;
		if (!to || !one.loaded || one.over) return;
		try {
			if (to === "downloads") {
				const path = saveInDownloads(one.path, one.name);
				await quarantine(path).catch((error) => {
					rmSync(path);
					throw error;
				});
				finish(one, `Saved ${path.split("/").at(-1)} in Downloads.`, {
					saved: path,
				});
				return;
			}
			const id = await saveInWorkspaceFiles(to, one, one.abort.signal);
			if (one.over) return;
			const from = one.source ? ` It came from ${one.source.url}.` : "";
			finish(one, `Saved ${one.name} in workspace Files.`, {
				told: `Saved ${one.name} (${size(one.bytes)}) in this workspace's Files as ${id}.${from}`,
			});
		} catch (error) {
			if (one.over) return;
			const reason = error instanceof Error ? error.message : "try again";
			const message = `${one.name} was not saved: ${reason}`;
			if (one.tedi) return finish(one, message);
			// The file is still here, so the person can choose again.
			one.to = null;
			one.message = message;
			render();
		}
	}
	/** Says why there is no download, to whoever started it. */
	function refuse(name: string, reason: string, byTedi: boolean) {
		const message = `${name} was not downloaded. ${reason}`;
		downloads = downloads.filter((one) => !one.over);
		downloads.push({ id: randomUUID(), name, over: true, message });
		if (byTedi) {
			if (expected) expected.resolve(message);
			else notice = message;
		}
		render();
		return false;
	}
	/** Whether this tab takes the download that is about to start. */
	function start(item: Electron.DownloadItem) {
		const tedi = host.tedi();
		const name = safeFileName(item.getFilename());
		const total = item.getTotalBytes();
		const no = (reason: string) => refuse(name, reason, Boolean(tedi));
		if (tedi && !(expected && tedi.files))
			return no("To save a file, use download with the target of its link.");
		if (
			tedi &&
			!item.getURLChain().every((url) => URL.parse(url)?.origin === tedi.origin)
		)
			return no(
				`It comes from outside ${tedi.origin}. Only the person can download it.`,
			);
		if (isRefusedType(name, item.getMimeType())) return no(PROGRAMS);
		if (total > WORKSPACE_FILE_MAX_BYTES) return no(TOO_LARGE);
		if (downloads.filter((one) => !one.over).length >= MAX_OPEN)
			return no("Save or cancel the other downloads first.");
		// A file the page made itself has no address, so the page's stands for it.
		const address = [item.getURL(), page.getURL()]
			.map((url) => URL.parse(url))
			.find((url) => url && /^https?:$/.test(url.protocol));
		const type = item.getMimeType().split(";")[0]!.trim();
		const folder = mkdtempSync(join(app.getPath("temp"), "tedix-download-"));
		folders.add(folder);
		app.off("will-quit", removeFolders).once("will-quit", removeFolders);
		const one: Download = {
			id: randomUUID(),
			name,
			mimeType: /^[\w!#$&^.+-]{1,60}\/[\w!#$&^.+-]{1,60}$/.test(type)
				? type
				: "application/octet-stream",
			bytes: 0,
			total,
			...(address && {
				source: {
					// What follows the path can hold a key to the file.
					url:
						address.pathname.length > 1000
							? address.origin
							: `${address.origin}${address.pathname}`,
					...(tedi && { tedi: tedi.name }),
				},
			}),
			folder,
			path: join(folder, "download"),
			item,
			abort: new AbortController(),
			tedi: tedi?.name,
			loaded: false,
			to: tedi?.files ?? null,
			over: false,
			message: "",
			result: Promise.withResolvers(),
		};
		item.setSavePath(one.path);
		item.on("updated", (_event, state) => {
			if (one.over) return;
			one.bytes = item.getReceivedBytes();
			one.total = item.getTotalBytes();
			const failed = `${name} was not downloaded.`;
			if (Math.max(one.bytes, one.total) > WORKSPACE_FILE_MAX_BYTES)
				finish(one, `${failed} ${TOO_LARGE}`);
			else if (state === "interrupted")
				finish(one, `${failed} The connection was interrupted.`);
			else render();
		});
		item.once("done", (_event, state) => {
			if (one.over) return;
			one.bytes = item.getReceivedBytes();
			void (async () => {
				const failed = `${name} was not downloaded.`;
				if (state !== "completed")
					return finish(one, `${failed} The site stopped sending it.`);
				one.loaded = true;
				if (one.bytes > WORKSPACE_FILE_MAX_BYTES)
					return finish(one, `${failed} ${TOO_LARGE}`);
				if (!one.bytes) return finish(one, `${failed} It is empty.`);
				if (await holdsProgram(one.path))
					return finish(one, `${failed} ${PROGRAMS}`);
				render();
				await save(one);
			})().catch(() => finish(one, `${name} could not be read.`));
		});
		downloads = downloads.filter((other) => !other.over);
		downloads.push(one);
		if (tedi) expected?.resolve(one);
		render();
		return true;
	}
	starts.set(page, start);
	/** Ends what nobody waits for any more. */
	function drop(which: (one: Download) => boolean) {
		for (const one of downloads as Download[])
			if (!one.over && which(one))
				finish(one, `${one.name} was not saved: the download was cancelled.`);
	}
	page.once("destroyed", () => {
		starts.delete(page);
		// What the person already sent on its way still arrives.
		drop((one) => !one.loaded || !one.to);
	});

	return {
		get shown() {
			return downloads.length > 0;
		},
		/** Names the workspace on screen, which the person can save to. */
		setWorkspace(files: WorkspaceFiles | null) {
			if (
				files?.workspaceId === open?.workspaceId &&
				files?.origin === open?.origin
			)
				return;
			open = files;
			render();
		},
		/** Takes a click in the row. Returns false for another address. */
		handle(url: URL) {
			if (url.origin + url.pathname !== LINK) return false;
			// The row can show another download than the one that was clicked.
			const one = downloads.find(({ id }) => id === url.searchParams.get("id"));
			switch (one && url.searchParams.get("do")) {
				case "workspace":
				case "local": {
					const download = one as Download;
					const local = url.searchParams.get("do") === "local";
					if (download.over || download.to || (!local && !open)) break;
					download.to = local ? "downloads" : open;
					download.message = "";
					render();
					void save(download);
					break;
				}
				case "show":
					if (one?.saved) shell.showItemInFolder(one.saved);
					break;
				case "cancel":
					if (one && !one.over) finish(one as Download, "");
					downloads = downloads.filter((other) => other !== one);
					render();
			}
			return true;
		},
		/** The tedi can no longer use the tab, so its downloads end too. */
		dropTedi() {
			ended++;
			expected = null;
			notice = "";
			drop((one) => Boolean(one.tedi));
		},
		/** Why the tedi cannot save a file here at all. */
		noPlace: () =>
			host.tedi()?.files
				? undefined
				: "Tedix Desktop does not know this chat's workspace yet. Ask the person to open this chat there, then try again.",
		/** Clicks for the tedi and waits for the file that follows. */
		async byTedi(
			click: () => Promise<string>,
			/** How long the caller still waits, in milliseconds. */
			left: () => number,
		) {
			const waiting = Promise.withResolvers<Download | string>();
			expected = waiting;
			const access = ended;
			let one: Download | string | null;
			try {
				const clicked = await click();
				if (clicked !== "Clicked") return clicked;
				one = await Promise.race([
					waiting.promise,
					delay(Math.min(START_MS, left())).then(() => null),
				]);
			} finally {
				if (expected === waiting) expected = null;
			}
			if (!one)
				return "Clicked, but no download started. Take a snapshot to see the page. A file on another site can only be downloaded by the person.";
			if (typeof one === "string") return one;
			const { result, name } = one;
			let late = false;
			void result.promise.then((message) => {
				if (late && access === ended) notice = message;
			});
			return Promise.race([
				result.promise,
				delay(Math.min(FINISH_MS, left())).then(() => {
					late = true;
					return `${name} is still being saved in this workspace's Files. A later step says when it is there.`;
				}),
			]);
		},
		/** Tells the tedi with its next step, once. */
		leaveNotice(message: string) {
			notice = message;
		},
		takeNotice() {
			// It has to fit beside a snapshot.
			const message = notice.slice(0, 400);
			notice = "";
			return message;
		},
	};
}
export type TabDownloads = ReturnType<typeof tabDownloads>;
