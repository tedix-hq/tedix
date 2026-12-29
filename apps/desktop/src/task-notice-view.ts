import { type BrowserWindow, WebContentsView } from "electron";

const actionOrigin = "https://task-notice.invalid";
const escapeText = (text: string) =>
	text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A local, unprivileged alert above the focused Tedix window. */
export function showTaskNotice(
	window: BrowserWindow,
	text: { title: string; body: string },
	action: "Open task" | "Open Work",
	open: () => void,
	dismiss: () => void,
): () => void {
	const view = new WebContentsView({
		webPreferences: {
			sandbox: true,
			contextIsolation: true,
			// It opens by itself, maybe in the middle of a sentence.
			focusOnNavigation: false,
		},
	});
	view.setVisible(false);
	view.setBackgroundColor("#00000000");
	const layout = () => {
		const { width } = window.getContentBounds();
		const cardWidth = Math.min(360, Math.max(0, width - 24));
		view.setBounds({
			x: width - cardWidth - 12,
			y: 12,
			width: cardWidth,
			height: 112,
		});
	};
	const close = () => {
		clearTimeout(timer);
		window.removeListener("resize", layout);
		window.removeListener("closed", dismiss);
		if (!window.isDestroyed()) window.contentView.removeChildView(view);
		if (!view.webContents.isDestroyed()) view.webContents.close();
	};
	const timer = setTimeout(dismiss, 12_000);
	window.on("resize", layout);
	window.once("closed", dismiss);
	view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	view.webContents.on("will-navigate", (event, url) => {
		event.preventDefault();
		if (url === `${actionOrigin}/open`) open();
		if (url === `${actionOrigin}/dismiss`) dismiss();
	});
	window.contentView.addChildView(view);
	layout();
	const html = `<!doctype html>
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
body { font: 13px -apple-system, sans-serif; margin: 0; color: CanvasText; }
aside { background: Canvas; border: 1px solid GrayText; border-radius: 12px; padding: 11px 13px; }
p { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: 6px 0 9px; }
a { color: LinkText; margin-right: 14px; }
</style>
<aside aria-label="Task notification"><strong>${escapeText(text.title)}</strong>
<p>${escapeText(text.body)}</p>
<a href="${actionOrigin}/open">${action}</a>
<a href="${actionOrigin}/dismiss">Dismiss</a></aside>`;
	void view.webContents
		.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
		.then(() => {
			if (!view.webContents.isDestroyed()) view.setVisible(true);
		})
		.catch(dismiss);
	return close;
}
