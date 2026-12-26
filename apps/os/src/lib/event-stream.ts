/**
 * The server sends something at least every 25 seconds. After a minute of
 * silence the connection is dead, for example after a laptop slept or changed
 * network, even when the browser still reports it as open.
 */
const SILENT_MS = 60_000;

/** Read a server event stream, and end it with an error once it goes silent. */
export async function* readEventStream<T>(
	open: (signal: AbortSignal) => Promise<AsyncIterable<T>>,
	signal: AbortSignal,
): AsyncGenerator<T> {
	const silence = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const listen = () => {
		clearTimeout(timer);
		timer = setTimeout(
			() => silence.abort(new Error("The event stream went silent")),
			SILENT_MS,
		);
	};
	listen();
	try {
		const events = await open(AbortSignal.any([signal, silence.signal]));
		for await (const event of events) {
			if (signal.aborted) return;
			listen();
			yield event;
		}
		silence.signal.throwIfAborted();
	} finally {
		clearTimeout(timer);
	}
}

/** Wait before connecting again; coming back online ends the wait. */
export function waitToReconnect(
	signal: AbortSignal,
	delay: number,
	options: { wakeOnline?: boolean } = {},
): Promise<void> {
	return new Promise<void>((resolve) => {
		const wake = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", wake);
			window.removeEventListener("online", wake);
			resolve();
		};
		const timer = setTimeout(wake, delay);
		signal.addEventListener("abort", wake, { once: true });
		if (options.wakeOnline !== false) window.addEventListener("online", wake);
	});
}
