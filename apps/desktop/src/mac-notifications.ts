import { Notification } from "electron";
import { saveSettings, settings } from "./setup-runtime";

/**
 * `ask`: nobody was asked yet. `on`: the person turned Mac notifications on
 * in Tedix, or an earlier version already made macOS ask. `later`: Not now.
 */
export type MacNotifications = "ask" | "on" | "later";

/** Something this app would notify about has happened since it started. */
let wanted = false;

/** Only macOS asks the person before an app may show notifications. */
export function macNotifications(): MacNotifications {
	if (process.platform !== "darwin") return "on";
	return settings().macNotifications ?? "ask";
}

/**
 * Settles an install from before this choice existed: those versions made
 * macOS ask right after sign-in, so only a first run still has to ask.
 */
export function settleMacNotifications(firstRun: boolean): void {
	if (process.platform === "darwin" && !settings().macNotifications)
		saveSettings({ macNotifications: firstRun ? "ask" : "on" });
}

/** Lets the banner in the main window ask, now that the answer is useful. */
export function wantNotifications(): void {
	wanted = true;
}

/** Whether the banner in the main window asks about notifications now. */
export const askingNotifications = () => wanted && macNotifications() === "ask";

/**
 * The first use of Electron's Notification makes macOS show its permission
 * banner, `isSupported()` included. So call this only with something to say:
 * until the person turned notifications on, Tedix asks in its own window.
 */
export function canNotify(): boolean {
	if (macNotifications() !== "on") {
		wantNotifications();
		return false;
	}
	return Notification.isSupported();
}

/** The person's answer; turning notifications on makes macOS ask right away. */
export function answerNotifications(on: boolean): void {
	saveSettings({ macNotifications: on ? "on" : "later" });
	if (on) Notification.isSupported();
}
