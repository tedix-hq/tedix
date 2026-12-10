import type { MenuItemConstructorOptions } from "electron";

export const DOCK_WAITING_ID = "dock-waiting";

export function dockMenuItems(
	newChat: MenuItemConstructorOptions,
	openOsPage: (path: string) => Promise<void>,
	openSettings: () => void,
	menuLabel: string,
): MenuItemConstructorOptions[] {
	return [
		newChat,
		{ label: "Tedix Home", click: () => void openOsPage("/") },
		{ label: "Settings…", click: openSettings },
		{
			id: DOCK_WAITING_ID,
			label: menuLabel,
			visible: Boolean(menuLabel),
			click: () => void openOsPage("/work?tab=needs-you&type=decisions"),
		},
	];
}
