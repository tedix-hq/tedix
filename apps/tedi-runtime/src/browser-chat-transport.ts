import type { BrowserBinding, QuickActionBinding } from "agents/browser";

type BrowserTransport = BrowserBinding & QuickActionBinding;

/** The SDK exposes target listings through getLiveViewUrl, sessionInfo and
 * startSession. Keep provider control endpoints out of all those results. */
export function browserChatTransport(
	browser: BrowserTransport,
): BrowserTransport {
	return {
		acquire: browser.acquire?.bind(browser),
		quickAction: browser.quickAction.bind(browser),
		async fetch(input, init) {
			const response = await browser.fetch(input, init);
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
