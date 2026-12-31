import { contextBridge, ipcRenderer } from "electron";
import type { PanelApi } from "./api";

const api: PanelApi = {
	pickAccount: (host) => ipcRenderer.invoke("pick-account", host),
	state: () => ipcRenderer.invoke("state"),
	set: (index, key, value) => ipcRenderer.invoke("set", index, key, value),
	action: (name) => ipcRenderer.invoke("action", name),
	localClaude: (connect) => ipcRenderer.invoke("local-claude", connect),
	setup: (action, id) => ipcRenderer.invoke("setup", action, id),
	copy: (text) => ipcRenderer.invoke("copy", text),
	open: (link) => ipcRenderer.invoke("open", link),
	openWork: (itemId) => ipcRenderer.invoke("open-work", itemId),
	openOs: (path) => ipcRenderer.invoke("open-os", path),
	openAtLogin: (on) => ipcRenderer.invoke("open-at-login", on),
	taskNotifications: (on) => ipcRenderer.invoke("task-notifications", on),
	macNotifications: (on) => ipcRenderer.invoke("mac-notifications", on),
	closeBrowserNotice: (openChat) =>
		ipcRenderer.invoke("browser-notice-close", openChat),
	browserPermissions: (id) => ipcRenderer.invoke("browser-permissions", id),
	openSignInImport: () => ipcRenderer.invoke("sign-ins-open"),
	pauseMachineTools: (paused) =>
		ipcRenderer.invoke("machine-tools-pause", paused),
	onState: (listener) => {
		ipcRenderer.on("state", (_event, state) => listener(state));
	},
	restartRunner: (index) => ipcRenderer.invoke("restart-runner", index),
	appearance: (mode) => ipcRenderer.invoke("appearance", mode),
	applyUpdate: () => ipcRenderer.invoke("update-apply"),
	updateSize: (width, height) =>
		ipcRenderer.invoke("update-size", width, height),
	onUpdate: (listener) => {
		ipcRenderer.on("update", (_event, view) => listener(view));
		ipcRenderer.send("update-ready");
	},
	onQuestion: (listener) => {
		ipcRenderer.on("question", (_event, view) => listener(view));
		ipcRenderer.send("question-ready");
	},
	answerQuestion: (response, checked) =>
		ipcRenderer.invoke("question-answer", response, checked),
	questionSize: (height) => ipcRenderer.invoke("question-size", height),
	newChat: (text) => ipcRenderer.invoke("new-chat", text),
	openLocalChat: () => ipcRenderer.invoke("open-local-chat"),
	macVoiceLauncher: (open) => ipcRenderer.invoke("mac-voice-launcher", open),
	closeInputBar: () => ipcRenderer.invoke("input-close"),
};
contextBridge.exposeInMainWorld("tedixShell", api);
