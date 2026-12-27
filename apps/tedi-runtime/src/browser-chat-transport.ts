import type { BrowserBinding, QuickActionBinding } from "agents/browser";

type BrowserTransport = BrowserBinding & QuickActionBinding;

/** Forward calls to the Browser Run binding. It is an RPC stub, so
 * `browser.acquire.bind(browser)` would not bind: it calls a remote method
 * named `acquire.bind`, and every later call throws a TypeError. */
export function forwardBrowser(browser: BrowserTransport): BrowserTransport {
	return {
		fetch: (...args) => browser.fetch(...args),
		quickAction: ((...args: Parameters<BrowserTransport["quickAction"]>) =>
			browser.quickAction(...args)) as BrowserTransport["quickAction"],
		acquire: browser.acquire && ((...args) => browser.acquire!(...args)),
		closeSession:
			browser.closeSession && ((...args) => browser.closeSession!(...args)),
	};
}

/** Browser Run answers every `Cloudflare.*` command for whoever controls the
 * session: getLiveView returns an interactive link with its token. The two
 * Target commands can carry another command inside them. */
const REFUSED_COMMAND =
	/^(?:Cloudflare\.|Target\.(?:sendMessageToTarget|exposeDevToolsProtocol)$)/;

/** Refuse provider control commands on every browser connection a chat script
 * can use. Host code keeps its own binding for the operator panel. */
export function refuseBrowserControl(
	browser: BrowserTransport,
): BrowserTransport {
	return {
		...forwardBrowser(browser),
		async fetch(input, init) {
			const response = await browser.fetch(input, init);
			const socket = response.webSocket;
			if (!socket) return response;
			const send = socket.send.bind(socket);
			socket.send = (message) => {
				const method: unknown =
					typeof message === "string" ? JSON.parse(message).method : undefined;
				if (typeof method !== "string" || REFUSED_COMMAND.test(method))
					throw new Error(
						`${String(method)} is not available in chat. For a human handoff, call request_browser_takeover.`,
					);
				send(message);
			};
			// Pin the guarded socket: the native getter may wrap it again.
			return Object.defineProperty(response, "webSocket", { value: socket });
		},
	};
}

/** The SDK exposes target listings through getLiveViewUrl, sessionInfo and
 * startSession. Keep provider control endpoints out of all those results. */
export function browserChatTransport(
	browser: BrowserTransport,
): BrowserTransport {
	const guarded = refuseBrowserControl(browser);
	return {
		...guarded,
		async fetch(input, init) {
			const response = await guarded.fetch(input, init);
			const { pathname } = new URL(
				input instanceof Request ? input.url : input,
			);
			if (
				!response.ok ||
				!/^\/v1\/devtools\/browser\/[\w-]+\/json\/list$/.test(pathname)
			)
				return response;
			const targets = (await response.json()) as Array<{
				id: string;
				type: string;
				url: string;
				title: string;
			}>;
			return Response.json(
				targets.map(({ id, type, url, title }) => ({
					id,
					type,
					url,
					title,
				})),
			);
		},
	};
}
