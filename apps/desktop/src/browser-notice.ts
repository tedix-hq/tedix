/**
 * A browser tab that a tedi asked for and Desktop refused, until the person
 * acts on it. The banner in the main window shows it, so it needs no Mac
 * notification permission. It never names the site or the chat.
 */
export interface BrowserNotice {
	/** The requesting chat's key; kept out of what the banner receives. */
	chat: string;
	/** Returns to the requesting chat, when this app has seen where it is. */
	openChat?: () => void;
}

let notice: BrowserNotice | undefined;

export const browserNotice = () => notice;

export function setBrowserNotice(next: BrowserNotice | undefined): void {
	notice = next;
}
