import { contextBridge, ipcRenderer } from "electron";

if (location.pathname.endsWith("/mac-launch.html")) {
	window.addEventListener("DOMContentLoaded", () =>
		document
			.getElementById("launch")
			?.addEventListener("click", () => ipcRenderer.send("mac-assist:launch")),
	);
} else
	contextBridge.exposeInMainWorld("macVoice", {
		access: (request: boolean) =>
			ipcRenderer.invoke("mac-assist:access", request),
		compact: () => ipcRenderer.invoke("mac-assist:compact"),
		planStep: (input: unknown, revision: number) =>
			ipcRenderer.invoke("mac-assist:planStep", { input, revision }),
		approve: (ticket: string, allowTask: boolean) =>
			ipcRenderer.invoke("mac-assist:approve", { ticket, allowTask }),
		share: () => ipcRenderer.invoke("mac-assist:share"),
		options: () => ipcRenderer.invoke("mac-assist:options"),
		connect: (sdp: string | null, model?: string, automatic?: boolean) =>
			ipcRenderer.invoke("mac-assist:connect", { sdp, model, automatic }),
		cancelActions: () => ipcRenderer.invoke("mac-assist:cancel-actions"),
		finder: (action: string, revision: number) =>
			ipcRenderer.invoke("mac-assist:finder", { action, revision }),
		end: (message: string) => ipcRenderer.invoke("mac-assist:end", message),
		stop: () => ipcRenderer.send("mac-assist:stop"),
	});
