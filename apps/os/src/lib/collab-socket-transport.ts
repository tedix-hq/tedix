import {
	type CollabClientFrame,
	type CollabServerFrame,
	encodeFrame,
	parseServerFrame,
} from "@/collab/protocol";

type CollabRequest = Extract<CollabClientFrame, { id: number }>;
type CollabReply = Extract<
	CollabServerFrame,
	{ t: "base" | "canonicalResult" | "result" | "live.state" | "live.result" }
>;
type CollabNotice = Exclude<CollabServerFrame, CollabReply | { t: "error" }>;

/** Transport-level failure. OT retries these; server errors are hard failures. */
export class CollabTransportError extends Error {}

/** A reply lost on an open socket must not leave its submission waiting forever. */
const COLLAB_REQUEST_TIMEOUT_MS = 30_000;

/** Encode frames and match replies to requests on the session's current socket. */
export class CollabSocketTransport {
	#nextRequestId = 1;
	#requests = new Map<
		number,
		{
			resolve: (value: CollabReply) => void;
			reject: (error: unknown) => void;
			timer: ReturnType<typeof setTimeout>;
		}
	>();

	constructor(private readonly socket: () => WebSocket | null) {}

	get open(): boolean {
		return this.socket()?.readyState === WebSocket.OPEN;
	}

	send(frame: CollabClientFrame): boolean {
		const socket = this.socket();
		if (!socket || socket.readyState !== WebSocket.OPEN) return false;
		try {
			socket.send(encodeFrame(frame));
			return true;
		} catch {
			return false;
		}
	}

	request(frame: CollabRequest): Promise<CollabReply> {
		return new Promise((resolve, reject) => {
			const socket = this.socket();
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				reject(new CollabTransportError("The collaboration socket is closed."));
				return;
			}
			const id = this.#nextRequestId++;
			const timer = setTimeout(() => {
				this.#take(id)?.reject(
					new CollabTransportError("The collaboration request timed out."),
				);
			}, COLLAB_REQUEST_TIMEOUT_MS);
			this.#requests.set(id, { resolve, reject, timer });
			try {
				socket.send(encodeFrame({ ...frame, id }));
			} catch (error) {
				this.#take(id)?.reject(
					new CollabTransportError((error as Error).message),
				);
			}
		});
	}

	receive(data: string): CollabNotice | undefined {
		const frame = parseServerFrame(data);
		if (!frame) return;
		switch (frame.t) {
			case "base":
			case "canonicalResult":
			case "result":
			case "live.state":
			case "live.result":
				this.#take(frame.id)?.resolve(frame);
				return;
			case "error":
				if (frame.id === null) return;
				this.#take(frame.id)?.reject(new Error(frame.message));
				return;
			default:
				return frame;
		}
	}

	/**
	 * Every outstanding request dies with the socket, as a transient failure:
	 * the OT client must resend its in-flight submission byte-identically rather
	 * than discard the user's work over a dropped connection.
	 */
	failPendingRequests(): void {
		for (const id of [...this.#requests.keys()]) {
			this.#take(id)?.reject(
				new CollabTransportError("The collaboration socket closed."),
			);
		}
	}

	#take(id: number) {
		const request = this.#requests.get(id);
		if (!request) return undefined;
		clearTimeout(request.timer);
		this.#requests.delete(id);
		return request;
	}
}
