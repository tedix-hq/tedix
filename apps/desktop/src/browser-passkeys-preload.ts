import { contextBridge, ipcRenderer } from "electron";
import { followClipboardReads } from "./browser-clipboard-reads";
import { answerPermissionQueries } from "./browser-permission-queries";

/**
 * Runs in the web page itself, before its own scripts. Electron has no event
 * for a page that asks for a passkey, so without this the person would see
 * nothing while the page waits. It only reports and cancels; the refusal while
 * a tedi acts is Chromium's own, in browser-passkeys.ts.
 */
function followPasskeys(report: (waiting: boolean) => void) {
	const requests = globalThis.CredentialsContainer?.prototype;
	const waiting = new Set<AbortController>();
	if (requests)
		for (const name of ["get", "create"] as const)
			requests[name] = new Proxy(requests[name], {
				apply(target, self, [options, ...rest]) {
					// A conditional request waits in the background and asks nobody.
					if (!options?.publicKey || options.mediation === "conditional")
						return Reflect.apply(target, self, [options, ...rest]);
					const stop = new AbortController();
					const signal = options.signal
						? AbortSignal.any([options.signal, stop.signal])
						: stop.signal;
					const result: Promise<Credential | null> = Reflect.apply(
						target,
						self,
						[{ ...options, signal }, ...rest],
					);
					waiting.add(stop);
					if (waiting.size === 1) report(true);
					const settled = () => {
						if (waiting.delete(stop) && !waiting.size) report(false);
					};
					result.then(settled, settled);
					return result;
				},
			});
	return () => {
		for (const stop of waiting)
			stop.abort(
				new DOMException(
					"The operation either timed out or was not allowed.",
					"NotAllowedError",
				),
			);
	};
}

const cancel = contextBridge.executeInMainWorld({
	func: followPasskeys,
	args: [(waiting: boolean) => ipcRenderer.send("browser-passkey", waiting)],
});
ipcRenderer.on("browser-passkey-cancel", () => cancel());
contextBridge.executeInMainWorld({
	func: answerPermissionQueries,
	args: [
		(name: string) => ipcRenderer.invoke("browser-permission-askable", name),
	],
});
contextBridge.executeInMainWorld({
	func: followClipboardReads,
	args: [() => ipcRenderer.send("browser-clipboard-read-failed")],
});
// Electron supplies native alert/confirm and no prompt. Keep all three in the
// tab's own chrome; the sync reply waits in this frame, never in the main process.
if (process.argv.includes("--tedix-person-tab"))
	contextBridge.executeInMainWorld({
		func: (
			ask: (
				type: string,
				message: string,
				initial: string,
			) => string | boolean | null,
		) => {
			window.alert = (message = "") => {
				ask("alert", String(message).slice(0, 4000), "");
			};
			window.confirm = (message = "") =>
				ask("confirm", String(message).slice(0, 4000), "") === true;
			window.prompt = (message = "", initial = "") =>
				ask(
					"prompt",
					String(message).slice(0, 4000),
					String(initial).slice(0, 4096),
				) as string | null;
		},
		args: [
			(type: string, message: string, initial: string) =>
				ipcRenderer.sendSync("browser-tab-dialog", type, message, initial) ??
				null,
		],
	});
