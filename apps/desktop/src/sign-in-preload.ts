import { contextBridge, ipcRenderer } from "electron";
import type { BrowserChoice, Brought, Choice, Listed } from "./sign-in-import";

/** What the sign-in window may ask; no other window has these. */
export type SignInApi = {
	browsers(): Promise<{ browsers: BrowserChoice[]; imported: string[] }>;
	sites(choice: Choice): Promise<Listed>;
	bring(choice: Choice, sites: string[]): Promise<Brought>;
	remove(): Promise<number>;
	diskAccess(): Promise<void>;
	close(): Promise<void>;
};

const api: SignInApi = {
	browsers: () => ipcRenderer.invoke("browsers"),
	sites: (choice) => ipcRenderer.invoke("sites", choice),
	bring: (choice, sites) => ipcRenderer.invoke("bring", choice, sites),
	remove: () => ipcRenderer.invoke("remove"),
	diskAccess: () => ipcRenderer.invoke("disk-access"),
	close: () => ipcRenderer.invoke("close"),
};
contextBridge.exposeInMainWorld("tedixSignIns", api);
