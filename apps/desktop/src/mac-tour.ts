import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	app,
	BrowserWindow,
	nativeImage,
	screen,
	shell,
	systemPreferences,
} from "electron";
import { desktopName } from "./channel";
import { log } from "./log";

const TASK = "task:";

export function macTour(root: string) {
	const completed = join(app.getPath("userData"), "control-mac-tour");
	const checkpoint = `${completed}-permissions`;
	const pending = () => existsSync(checkpoint);
	function clearCheckpoint() {
		try {
			rmSync(checkpoint, { force: true });
		} catch {
			log("Could not clear the Control Mac permissions checkpoint.");
		}
	}
	/** The task that was typed when Screen Recording turned out to be missing. */
	function keptTask() {
		try {
			const saved = readFileSync(checkpoint, "utf8");
			return saved.startsWith(TASK) ? saved.slice(TASK.length) : undefined;
		} catch {
			return undefined;
		}
	}
	function remember(content: string) {
		try {
			writeFileSync(checkpoint, content, { mode: 0o600 });
		} catch {
			log("Could not remember the Control Mac permissions page.");
		}
	}
	let finished = false;
	let current: BrowserWindow | undefined;
	/** With `task`, opens on the permissions page and hands the task back after it. */
	function show(
		open: (task?: string) => void,
		hasShortcut: boolean,
		task?: string,
	) {
		if (task !== undefined) remember(TASK + task);
		const area = screen.getPrimaryDisplay().workArea;
		const size = Math.min(600, area.width - 16, area.height - 16);
		const win = (current = new BrowserWindow({
			width: size,
			height: size,
			show: false,
			title: "Control Mac",
			frame: false,
			resizable: false,
			fullscreenable: false,
			webPreferences: {
				preload: join(root, "out", "mac-tour-preload.cjs"),
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
		}));
		const contents = win.webContents;
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-navigate", (e) => e.preventDefault());
		const permissions = () => ({
			control: systemPreferences.isTrustedAccessibilityClient(false),
			screen: systemPreferences.getMediaAccessStatus("screen") === "granted",
			device: Number.parseInt(process.getSystemVersion()) >= 27,
			name: desktopName,
			hasShortcut,
		});
		let help: "control" | "screen" | undefined;
		function layout(kind?: typeof help) {
			help = kind;
			win.setAlwaysOnTop(!!kind, "floating");
			const width = kind ? Math.min(size, 532) : size;
			const height = kind ? 116 : size;
			win.setBounds({
				width,
				height,
				x: area.x + Math.floor((area.width - width) / 2),
				y:
					area.y +
					(kind
						? area.height - height - 14
						: Math.floor((area.height - height) / 2)),
			});
			if (!kind) win.show();
		}
		contents.ipc.on("tour", (event, action: unknown) => {
			if (event.senderFrame !== contents.mainFrame) return;
			switch (action) {
				case "status": {
					const state = permissions();
					if (help && state[help]) layout();
					contents.send("permissions", state);
					break;
				}
				case "control":
				case "screen": {
					// System Settings can quit the app before another renderer event.
					if (keptTask() === undefined) remember("permissions");
					layout(action);
					const page = action === "control" ? "Accessibility" : "ScreenCapture";
					void shell
						.openExternal(
							"x-apple.systempreferences:com.apple.preference.security?Privacy_" +
								page,
						)
						.catch(() => {
							if (!win.isDestroyed()) {
								layout();
								contents.send("settings-error");
							}
						});
					break;
				}
				case "back":
					layout();
					break;
				case "drag":
					if (help && app.isPackaged)
						contents.startDrag({
							file: resolve(process.execPath, "../../.."),
							icon: nativeImage
								.createFromPath(join(root, "assets/icon.png"))
								.resize({ width: 48 }),
						});
					break;
				case "close":
					clearCheckpoint();
					win.close();
					break;
				case "finish": {
					const task = keptTask();
					clearCheckpoint();
					finished = true;
					try {
						writeFileSync(completed, "1", { mode: 0o600 });
					} catch {
						log("Could not remember Control Mac tour completion.");
					}
					win.destroy();
					open(task);
				}
			}
		});
		win.once("closed", () => {
			current = undefined;
		});
		win.once("ready-to-show", () => win.show());
		void win
			.loadFile(join(root, "mac-tour.html"), {
				query: pending() ? { page: "permissions" } : undefined,
			})
			.catch(() => {
				if (!win.isDestroyed()) win.destroy();
			});
	}
	return {
		pending,
		first: () => !finished && !existsSync(completed),
		visible: () => !!current,
		focus: () => current?.show(),
		show,
	};
}
