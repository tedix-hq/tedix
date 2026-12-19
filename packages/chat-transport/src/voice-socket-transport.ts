import type {
	VoiceTransport,
	VoiceTransportCloseInfo,
} from "agents/voice/client";

export class VoiceSocketTransport implements VoiceTransport {
	#socket: WebSocket | null = null;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#shouldReconnect = false;
	readonly #url: string;
	readonly #protocols?: string | string[];
	readonly #reconnect: boolean;

	onopen: (() => void) | null = null;
	onclose: ((info?: VoiceTransportCloseInfo) => void) | null = null;
	onerror: ((error?: unknown) => void) | null = null;
	onmessage: ((data: string | ArrayBuffer | Blob) => void) | null = null;

	constructor(
		url: string,
		protocols?: string | string[],
		options: { reconnect?: boolean } = {},
	) {
		this.#url = url;
		this.#protocols = protocols;
		this.#reconnect = options.reconnect ?? false;
	}

	get connected(): boolean {
		return this.#socket?.readyState === WebSocket.OPEN;
	}

	connect(): void {
		this.#shouldReconnect = true;
		if (this.#socket || this.#reconnectTimer) return;
		const socket = new WebSocket(this.#url, this.#protocols);
		socket.binaryType = "arraybuffer";
		socket.onopen = () => this.onopen?.();
		socket.onerror = (event) => this.onerror?.(event);
		socket.onmessage = (event) => this.onmessage?.(event.data);
		socket.onclose = (event) => {
			this.#socket = null;
			this.onclose?.({
				code: event.code,
				reason: event.reason,
				wasClean: event.wasClean,
			});
			if (this.#shouldReconnect && this.#reconnect) {
				this.#reconnectTimer = setTimeout(() => {
					this.#reconnectTimer = null;
					this.connect();
				}, 1_000);
			}
		};
		this.#socket = socket;
	}

	disconnect(): void {
		this.#shouldReconnect = false;
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
		this.#socket?.close();
		this.#socket = null;
	}

	sendJSON(data: Record<string, unknown>): void {
		if (this.connected) this.#socket?.send(JSON.stringify(data));
	}

	sendBinary(data: ArrayBuffer): void {
		if (this.connected) this.#socket?.send(data);
	}
}

export function voiceWebSocketUrl(baseUrl: string, pathname: string): string {
	const url = new URL(baseUrl);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.pathname = pathname;
	url.search = "";
	url.hash = "";
	return url.href;
}
