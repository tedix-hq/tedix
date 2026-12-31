import { contextBridge, ipcRenderer } from "electron";
import { controlMacKeys } from "./channel";

window.addEventListener("DOMContentLoaded", () => {
	const keys = document.getElementById("approve-keys");
	if (keys) keys.textContent = controlMacKeys.words;
});

contextBridge.exposeInMainWorld("macVoice", {
	mode: () => ipcRenderer.invoke("mac-voice:mode"),
	windows: () => ipcRenderer.invoke("mac-voice:windows"),
	share: (id: string) => ipcRenderer.invoke("mac-voice:share", id),
	connect: (sdp: string) => ipcRenderer.invoke("mac-voice:connect", sdp),
	cancelActions: () => ipcRenderer.invoke("mac-voice:cancel-actions"),
	interruptAzure: (muted: boolean) =>
		ipcRenderer.invoke("mac-voice:interrupt-azure", muted),
	target: (revision: number) =>
		ipcRenderer.invoke("mac-voice:target", revision),
	review: (request: unknown) => ipcRenderer.invoke("mac-voice:review", request),
	float: () => ipcRenderer.invoke("mac-voice:float"),
	inputPermission: () => ipcRenderer.invoke("mac-voice:input-permission"),
	finder: (action: string, revision: number) =>
		ipcRenderer.invoke("mac-voice:finder", { action, revision }),
	end: () => ipcRenderer.invoke("mac-voice:end"),
	stop: () => ipcRenderer.send("mac-voice:stop"),
});
