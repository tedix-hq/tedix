import {
	app,
	type BrowserWindow,
	dialog,
	nativeTheme,
	type WebContentsView,
} from "electron";
import type { UpdateClick } from "./cli";
import { isOsHost } from "./navigation";
import { settings } from "./setup-runtime";

export const windowState: {
	mainWindow?: BrowserWindow;
	os?: WebContentsView;
	loginBanner?: WebContentsView;
	settingsView?: WebContentsView;
	/** Settings without Tedix Cloud: before sign-in, in setup and on this Mac. */
	localSettings?: BrowserWindow;
	setupWindow?: BrowserWindow;
	/** The person chose Try it on this Mac in the first-run setup. */
	localChosen: boolean;
	/** The Tedix OS page the main window loads once it is first shown. */
	osPageOnShow?: string;
	/** Quit was chosen: windows really close now instead of hiding. */
	quitting: boolean;
	/** This start follows a click to update: what it reopens and how it looks. */
	restoring?: UpdateClick;
	layoutMain: () => void;
} = { localChosen: false, quitting: false, layoutMain: () => {} };

/**
 * Tedix OS lives at `os.tedix.dev`, where the sign-in picks the organization,
 * and at `<organization>.os.tedix.dev`. The app opens the one used last.
 */
export function osOrigin(): string {
	const host = settings().host ?? "";
	return `https://${isOsHost(host) ? host : "os.tedix.dev"}`;
}

/** Tells the person what happened; `detail` says what to do next. */
export async function tell(message: string, detail: string, buttons = ["OK"]) {
	await app.whenReady();
	const options = {
		type: "info" as const,
		message,
		detail,
		buttons,
		defaultId: 0,
		cancelId: buttons.length - 1,
	};
	const window =
		windowState.mainWindow?.isDestroyed() ||
		!windowState.mainWindow?.isVisible()
			? undefined
			: windowState.mainWindow;
	const { response } = window
		? await dialog.showMessageBox(window, options)
		: await dialog.showMessageBox(options);
	return response;
}

export const windowColour = () =>
	nativeTheme.shouldUseDarkColors ? "#1a1a1c" : "#fafafa";
