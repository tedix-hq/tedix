import type { ComponentType, ReactNode } from "react";

type OfflineShell = ComponentType<{
	workspaceContent: ReactNode;
	pageUnavailable: boolean;
}>;

let shell: OfflineShell | undefined;

/**
 * The shell registers itself when its code loads, so the route error panel can
 * keep the menu around a page whose own code cannot be fetched offline. The
 * panel cannot import the shell: it is in the first bundle and the shell is not.
 */
export function registerOfflineShell(component: OfflineShell): void {
	shell = component;
}

export function offlineShell(): OfflineShell | undefined {
	return shell;
}
