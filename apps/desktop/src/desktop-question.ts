import { join } from "node:path";
import {
	app,
	BrowserWindow,
	ipcMain,
	screen,
	type WebPreferences,
} from "electron";
import type { QuestionView } from "./api";
import { windowColour, windowState } from "./desktop-window-state";
import { log } from "./log";

export function createDesktopQuestion(root: string, localPage: WebPreferences) {
	/** The question window that is open now, and how it answers. */
	let question:
		| {
				window: BrowserWindow;
				view: QuestionView;
				settle: (answer: Electron.MessageBoxReturnValue) => void;
		  }
		| undefined;
	/** Settles once the last answered question's window is gone. */
	let questionClosing: Promise<void> = Promise.resolve();

	/**
	 * Asks in the app's own small window (question.html) rather than a native
	 * dialog: macOS stacks a native dialog's buttons when it has little text and
	 * opens it on any screen. This one keeps the buttons in a row and opens
	 * centred on the screen the Tedix window is on. Every button is a real,
	 * reachable button, and closing the window answers `cancelId`.
	 */
	async function ask(
		options: Electron.MessageBoxOptions,
	): Promise<Electron.MessageBoxReturnValue> {
		await app.whenReady();
		question?.window.close();
		const view: QuestionView = {
			message: options.message,
			detail: options.detail ?? "",
			buttons: options.buttons?.length ? options.buttons : ["OK"],
			defaultId: options.defaultId ?? 0,
			cancelId:
				options.cancelId ?? Math.max((options.buttons?.length ?? 1) - 1, 0),
			checkboxLabel: options.checkboxLabel,
			checkboxChecked: options.checkboxChecked,
		};
		const width = 420;
		const anchor =
			windowState.mainWindow &&
			!windowState.mainWindow.isDestroyed() &&
			windowState.mainWindow.isVisible()
				? windowState.mainWindow.getBounds()
				: undefined;
		const area = (
			anchor
				? screen.getDisplayMatching(anchor)
				: screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
		).workArea;
		const window = new BrowserWindow({
			width,
			height: 200,
			useContentSize: true,
			x: Math.round(area.x + (area.width - width) / 2),
			y: Math.round(area.y + area.height * 0.25),
			show: false,
			frame: false,
			title: options.message,
			resizable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			alwaysOnTop: true,
			backgroundColor: windowColour(),
			webPreferences: localPage,
		});
		window.setMenuBarVisibility(false);
		window.webContents.on("will-navigate", (event) => event.preventDefault());
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		return new Promise((resolve) => {
			let answered = false;
			const settle = (answer: Electron.MessageBoxReturnValue) => {
				if (answered) return;
				answered = true;
				if (question?.window === window) question = undefined;
				resolve(answer);
				if (!window.isDestroyed()) {
					questionClosing = new Promise((closed) =>
						window.once("closed", () => closed()),
					);
					window.close();
				}
			};
			question = { window, view, settle };
			window.on("closed", () =>
				settle({
					response: view.cancelId,
					checkboxChecked: view.checkboxChecked === true,
				}),
			);
			void window.loadFile(join(root, "question.html"));
			// The page sizes and shows the window; if it never does, show it
			// anyway, so a question can never wait unseen.
			setTimeout(() => {
				if (answered || window.isDestroyed() || window.isVisible()) return;
				log("question: shown before its page reported a size");
				app.focus({ steal: true });
				window.show();
				window.focus();
			}, 3000);
		});
	}

	function registerHandlers(): void {
		// Only the question window may answer the question.
		const fromQuestion = (event: { sender: Electron.WebContents }) =>
			event.sender === question?.window.webContents;
		ipcMain.on("question-ready", (event) => {
			if (fromQuestion(event)) event.sender.send("question", question?.view);
		});
		ipcMain.handle("question-size", (event, height: number) => {
			if (!fromQuestion(event) || !question) throw new Error("Not allowed");
			const { window } = question;
			window.setContentSize(
				420,
				Math.max(72, Math.min(Number(height) || 0, 640)),
			);
			app.focus({ steal: true });
			window.show();
			window.focus();
		});
		ipcMain.handle(
			"question-answer",
			(event, response: number, checked: boolean) => {
				if (!fromQuestion(event) || !question) throw new Error("Not allowed");
				const { view, settle } = question;
				settle({
					response:
						Number.isInteger(response) &&
						response >= 0 &&
						response < view.buttons.length
							? response
							: view.cancelId,
					checkboxChecked: checked === true,
				});
			},
		);
	}

	return {
		ask,
		registerHandlers,
		get current() {
			return question;
		},
		get closing() {
			return questionClosing;
		},
	};
}
