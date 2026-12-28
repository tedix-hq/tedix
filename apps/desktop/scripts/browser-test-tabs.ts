import type { BaseWindow, WebContentsView } from "electron";
import { browserTabViews } from "../src/browser-surface";

const made = new WeakMap<BaseWindow, TestTab>();

/**
 * A browser tab as the tests look at it. On screen, a docked tab's views are
 * views of the Tedix window; otherwise they are in the tab's own window.
 */
function testTab(
	parent: BaseWindow,
	own: BaseWindow,
	views: () => WebContentsView[],
) {
	const toolbar = views()[0]!;
	/** On screen as views of the Tedix window. */
	const docked = () =>
		!parent.isDestroyed() && parent.contentView.children.includes(toolbar);
	return {
		/** The toolbar's renderer. */
		webContents: toolbar.webContents,
		/** The page first, then the tedi's pointer once it has shown. */
		get contentView() {
			return { children: views().slice(1) };
		},
		docked,
		isDestroyed: () => own.isDestroyed(),
		isVisible: () => (docked() ? parent.isVisible() : own.isVisible()),
		isResizable: () => own.isResizable(),
		getParentWindow: () => own.getParentWindow(),
		/** On the screen, so a docked and a floating tab compare alike. */
		getBounds() {
			if (!docked()) return own.getBounds();
			const { x, y } = parent.getContentBounds();
			const at = toolbar.getBounds();
			return { ...at, x: x + at.x, y: y + at.y };
		},
		getContentSize() {
			const { width, height } = this.getBounds();
			return [width, height];
		},
		/** Takes the tab's own window off screen behind the app's back. */
		hide: () => own.hide(),
		showInactive: () => own.showInactive(),
		show: () => own.show(),
		setSize: (width: number, height: number) => own.setSize(width, height),
		/** As when the system closes the tab's window. */
		close: () => own.close(),
	};
}
export type TestTab = ReturnType<typeof testTab>;

/** Every tab that belongs to the Tedix window, oldest first. */
export function tabsOf(parent: BaseWindow): TestTab[] {
	return parent.getChildWindows().flatMap((own) => {
		const views = browserTabViews(own);
		if (!views) return [];
		let tab = made.get(own);
		if (!tab) made.set(own, (tab = testTab(parent, own, () => views)));
		return [tab];
	});
}
