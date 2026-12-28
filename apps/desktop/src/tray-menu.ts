import {
	BaseWindow,
	type Menu,
	type MenuItemConstructorOptions,
	type Rectangle,
	screen,
	type Tray,
} from "electron";

/**
 * What the menu bar icon says. `problem` is a short line about work this
 * computer cannot receive; it is added to the count and never replaces it.
 * `count` alone goes on the Dock icon.
 */
export function trayStatus(
	needsSignIn: boolean,
	waiting: unknown,
	problem = "",
) {
	if (needsSignIn)
		return {
			title: "!",
			tooltip: "Tedix needs sign-in",
			menuLabel: "",
			count: "",
		};
	const known =
		typeof waiting === "string" && /^[1-9]\d{0,14}\+?$/.test(waiting);
	const menuLabel = known ? `${waiting} waiting for you` : "";
	const count = !known ? "" : parseInt(waiting, 10) > 99 ? "99+" : waiting;
	return {
		title: [count, problem && "!"].filter(Boolean).join(" "),
		tooltip: ["Tedix", menuLabel, problem].filter(Boolean).join(" · "),
		menuLabel,
		count,
	};
}

/** Diagnostics entries for the menu bar menu. */
export function diagnosticItems(
	openLogs: () => void,
	copyDiagnostics: () => void,
): MenuItemConstructorOptions[] {
	return [
		{ label: "Open logs", click: openLogs },
		{ label: "Copy diagnostics", click: copyDiagnostics },
	];
}

export function bindTrayMenu(
	tray: Tray,
	openInput: () => void,
	createMenu: () => Menu,
): void {
	const showMenu = (bounds: Rectangle) => {
		// Tray.popUpContextMenu ignores coordinates on macOS and clicks the
		// stored status item. Use the event's icon bounds and a window on its
		// display: Menu.popup coordinates are relative to that window's content.
		const { workArea } = screen.getDisplayMatching(bounds);
		const window = new BaseWindow({
			x: workArea.x,
			y: workArea.y,
			width: 1,
			height: 1,
			show: false,
			frame: false,
			focusable: false,
			skipTaskbar: true,
		});
		const origin = window.getContentBounds();
		createMenu().popup({
			window,
			x: bounds.x - origin.x,
			y: bounds.y + bounds.height - origin.y,
			callback: () => window.destroy(),
		});
	};
	tray.on("click", (event, bounds) => {
		if (event.ctrlKey) return showMenu(bounds);
		openInput();
	});
	tray.on("right-click", (_event, bounds) => showMenu(bounds));
}
