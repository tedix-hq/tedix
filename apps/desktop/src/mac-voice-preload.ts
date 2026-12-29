import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("macVoice", {
	windows: () => ipcRenderer.invoke("mac-voice:windows"),
	share: (id: string) => ipcRenderer.invoke("mac-voice:share", id),
	connect: (sdp: string) => ipcRenderer.invoke("mac-voice:connect", sdp),
	cancelActions: () => ipcRenderer.invoke("mac-voice:cancel-actions"),
	finder: (action: string, revision: number) =>
		ipcRenderer.invoke("mac-voice:finder", { action, revision }),
	end: () => ipcRenderer.invoke("mac-voice:end"),
	stop: () => ipcRenderer.send("mac-voice:stop"),
});
