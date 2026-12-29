declare global {
	interface Window {
		/** The connection `index.html` opened for a chat link, until it is used. */
		tedixBootChat?: {
			socket: WebSocket;
			frames: MessageEvent[];
			timer: ReturnType<typeof setTimeout>;
		};
	}
}

/**
 * The connection `index.html` opened for this chat, else a new one. What
 * arrived before the page took it over is handed on first, in order.
 */
export function openChatSocket(url: string): WebSocket {
	const boot = window.tedixBootChat;
	if (!boot) return new WebSocket(url);
	window.tedixBootChat = undefined;
	clearTimeout(boot.timer);
	const { socket, frames } = boot;
	if (socket.url !== url || socket.readyState > WebSocket.OPEN) {
		socket.close();
		return new WebSocket(url);
	}
	// The caller sets its handlers now; nothing can arrive before this runs.
	if (socket.readyState === WebSocket.OPEN)
		queueMicrotask(() => {
			socket.onopen?.(new Event("open"));
			for (const frame of frames) socket.onmessage?.(frame);
		});
	return socket;
}
