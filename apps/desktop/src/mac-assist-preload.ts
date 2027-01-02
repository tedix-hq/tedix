import { contextBridge, ipcRenderer } from "electron";
import { controlMacApproval, controlMacKeys, desktopName } from "./channel";

if (location.pathname.endsWith("/mac-launch.html")) {
	window.addEventListener("DOMContentLoaded", () => {
		const launch = document.getElementById("launch")!;
		launch.title = `Control Mac in ${desktopName}`;
		launch.setAttribute("aria-label", `Control Mac in ${desktopName}`);
		launch.querySelector("small")!.textContent =
			desktopName.split(" ")[1] ?? desktopName;
		launch.addEventListener("click", () =>
			ipcRenderer.send("mac-assist:launch"),
		);
	});
} else
	contextBridge.exposeInMainWorld("macVoice", {
		desktopName,
		keys: controlMacKeys.symbols,
		/** This copy acts on the person's own requests without asking first. */
		acts: controlMacApproval === "log",
		pcm: (data: Uint8Array | null) =>
			ipcRenderer.invoke("mac-assist:pcm", data),
		tour: (task?: string) => ipcRenderer.invoke("mac-assist:tour", task),
		openTedix: () => ipcRenderer.invoke("mac-assist:openTedix"),
		access: (request: boolean) =>
			ipcRenderer.invoke("mac-assist:access", request),
		screenRefused: () => ipcRenderer.invoke("mac-assist:screenRefused"),
		waitForScreenAlert: (alongside?: boolean) =>
			ipcRenderer.invoke("mac-assist:waitForScreenAlert", alongside),
		screenSettings: () => ipcRenderer.invoke("mac-assist:screenSettings"),
		resume: (text: string) => ipcRenderer.invoke("mac-assist:resume", text),
		compact: (typed = false) => ipcRenderer.invoke("mac-assist:compact", typed),
		focusPrompt: () => ipcRenderer.invoke("mac-assist:focus-prompt"),
		focusCorrection: (open: boolean) =>
			ipcRenderer.invoke("mac-assist:focus-correction", open),
		revise: (callback: () => void) =>
			ipcRenderer.on("mac-assist:revise", callback),
		height: (pixels: number, width?: number) =>
			void ipcRenderer
				.invoke("mac-assist:height", width ? { pixels, width } : pixels)
				.catch(() => {}),
		planStep: (input: unknown, revision: number) =>
			ipcRenderer.invoke("mac-assist:planStep", { input, revision }),
		waitFocus: (taskId: string) =>
			ipcRenderer.invoke("mac-assist:waitFocus", taskId),
		approve: (
			ticket: string,
			decision: "automatic" | "once" | "task",
			place?: object,
		) => ipcRenderer.invoke("mac-assist:approve", { ticket, decision, place }),
		look: (input: unknown) => ipcRenderer.invoke("mac-assist:look", input),
		drop: (ticket: string, expired?: boolean) =>
			ipcRenderer.invoke("mac-assist:drop", { ticket, expired }),
		share: (config: unknown) => ipcRenderer.invoke("mac-assist:share", config),
		ink: (enabled: boolean) => ipcRenderer.invoke("mac-assist:ink", enabled),
		guideFocus: (callback: (panelInFront: boolean) => void) =>
			ipcRenderer.on("mac-assist:guide-focus", (_, inFront) =>
				callback(inFront),
			),
		aim: (place?: object) => ipcRenderer.invoke("mac-assist:aim", place),
		guideWindowChanged: () =>
			ipcRenderer.invoke("mac-assist:guide-window-changed"),
		eraseDrawings: () => ipcRenderer.invoke("mac-assist:erase-drawings"),
		drawings: (callback: (count: number) => void) =>
			ipcRenderer.on("mac-assist:drawings", (_, count) => callback(count)),
		save: (config: unknown) => ipcRenderer.invoke("mac-assist:save", config),
		windows: () => ipcRenderer.invoke("mac-assist:windows"),
		done: () => ipcRenderer.invoke("mac-assist:done"),
		timing: (report: unknown) =>
			ipcRenderer.invoke("mac-assist:timing", report),
		stale: (numbers: number[]) =>
			ipcRenderer.invoke("mac-assist:stale", numbers),
		live: (sdp: string) => ipcRenderer.invoke("mac-assist:live", sdp),
		disconnect: () => ipcRenderer.invoke("mac-assist:disconnect"),
		liveEnded: (callback: (reason: string, message: string) => void) =>
			ipcRenderer.on("mac-assist:live-ended", (_, reason, message) =>
				callback(reason, message),
			),
		listen: (wav: Uint8Array) => ipcRenderer.invoke("mac-assist:listen", wav),

		draft: (text: string) => ipcRenderer.invoke("mac-assist:draft", text),
		remember: (text: string, keep: boolean, secrets: string[]) =>
			ipcRenderer.invoke("mac-assist:remember", { text, keep, secrets }),
		clearRecent: () => ipcRenderer.invoke("mac-assist:clearRecent"),
		takeover: (callback: (revision: number, reason?: string) => void) =>
			ipcRenderer.on("mac-assist:takeover", (_, revision, reason) =>
				callback(revision, reason),
			),
		waitingInput: (callback: (move: boolean) => void) =>
			ipcRenderer.on("mac-assist:waiting-input", (_, move) => callback(move)),
		hold: (move: boolean, revision: number) =>
			ipcRenderer.invoke("mac-assist:hold", { move, revision }),
		continueTask: (revision: number, manual: boolean) =>
			ipcRenderer.invoke("mac-assist:continue", { revision, manual }),
		acted: (callback: () => void) =>
			ipcRenderer.on("mac-assist:acted", () => callback()),
		hideable: () => ipcRenderer.invoke("mac-assist:hideable"),
		picture: (callback: (picture: Uint8Array) => void) =>
			ipcRenderer.on("mac-assist:picture", (_, picture) => callback(picture)),
		findModels: () => ipcRenderer.invoke("mac-assist:findModels"),
		getOllama: () => ipcRenderer.invoke("mac-assist:getOllama"),
		download: () => ipcRenderer.invoke("mac-assist:download"),
		cancelDownload: () => ipcRenderer.invoke("mac-assist:cancelDownload"),
		downloading: (callback: (part: number) => void) =>
			ipcRenderer.on("mac-assist:downloading", (_, part) => callback(part)),
		hear: (on: boolean) => ipcRenderer.invoke("mac-assist:hear", on),
		sound: (callback: (part?: Uint8Array) => void) =>
			ipcRenderer.on("mac-assist:sound", (_, part) => callback(part)),
		notice: (callback: (message: string) => void) =>
			ipcRenderer.on("mac-assist:notice", (_, message) => callback(message)),
		told: (callback: (news: { text: string; job?: string }) => void) =>
			ipcRenderer.on("mac-assist:told", (_, news) => callback(news)),
		showJob: (id: string) => ipcRenderer.invoke("mac-assist:showJob", id),
		handoff: (text: string, lesson: boolean, asked: number) =>
			ipcRenderer.invoke("mac-assist:handoff", { text, lesson, asked }),
		isHandoff: (text: string) =>
			ipcRenderer.invoke("mac-assist:handoff", { text, classify: true }),
		keepStops: (notes: unknown[], out: number[]) =>
			ipcRenderer.invoke("mac-assist:keep-stops", { notes, out }),
		lateStops: () => ipcRenderer.invoke("mac-assist:late-stops"),
		unstopped: (index: number) =>
			ipcRenderer.invoke("mac-assist:unstopped", index),
		options: () => ipcRenderer.invoke("mac-assist:options"),
		connect: (sdp: string | null, model?: string, automatic?: boolean) =>
			ipcRenderer.invoke("mac-assist:connect", { sdp, model, automatic }),
		cancelActions: (speech: boolean, cancelledRevision?: number) =>
			ipcRenderer.invoke("mac-assist:cancel-actions", {
				speech,
				cancelledRevision,
			}),
		declared: (taskId: string) =>
			ipcRenderer.invoke("mac-assist:declared", taskId),
		finder: (action: string, revision: number) =>
			ipcRenderer.invoke("mac-assist:finder", { action, revision }),
		end: (message: string, recap?: string, report?: object) =>
			ipcRenderer.invoke(
				"mac-assist:end",
				recap === undefined ? message : { result: message, recap, report },
			),
		stop: () => ipcRenderer.send("mac-assist:stop"),
	});
