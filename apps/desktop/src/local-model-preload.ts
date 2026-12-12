import { contextBridge, ipcRenderer } from "electron";
import type {
	LocalModelPreferences,
	LocalModelRequest,
	LocalModelServer,
} from "./local-model-client";

interface LocalModelChatApi {
	preferences(): Promise<LocalModelPreferences>;
	savePreferences(preferences: LocalModelPreferences): Promise<void>;
	models(server: LocalModelServer): Promise<string[]>;
	reply(request: LocalModelRequest): Promise<string>;
	stop(): Promise<void>;
	onText(listener: (text: string) => void): void;
}

declare global {
	interface Window {
		localModelChat: LocalModelChatApi;
	}
}

const api: LocalModelChatApi = {
	preferences: () => ipcRenderer.invoke("local-model:preferences"),
	savePreferences: (preferences) =>
		ipcRenderer.invoke("local-model:save-preferences", preferences),
	models: (server) => ipcRenderer.invoke("local-model:models", server),
	reply: (request) => ipcRenderer.invoke("local-model:reply", request),
	stop: () => ipcRenderer.invoke("local-model:stop"),
	onText: (listener) => {
		ipcRenderer.on("local-model:text", (_event, text: string) =>
			listener(text),
		);
	},
};

contextBridge.exposeInMainWorld("localModelChat", api);
