import {
	GuestBrowserViewSchema,
	type GuestBrowserViewer,
} from "@tedix/api-contract/schemas/tedi-guest-turn";

const VIEW_LIFETIME_MS = 60_000;
const TARGET_POLL_MS = 250;
const MAX_TARGET_POLL_MS = 5_000;

/**
 * Observe the browser connection the guest tool actually opens. A quick
 * action has no CDP connection and a refused tool never reaches this binding.
 */
export function observeChatBrowser(
	browser: BrowserRun,
	viewer: GuestBrowserViewer,
) {
	const controller = new AbortController();
	let observing: Promise<void> | undefined;
	return {
		binding: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const response = await browser.fetch(input, init);
				if (
					response.status === 101 &&
					!observing &&
					!controller.signal.aborted
				) {
					const sessionId = new URL(
						input instanceof Request ? input.url : input,
					).pathname.match(/^\/v1\/devtools\/browser\/([\w-]+)$/)?.[1];
					if (sessionId) {
						observing = watchChatBrowser(
							browser,
							viewer,
							sessionId,
							controller.signal,
						);
					}
				}
				return response;
			},
			acquire: ((...args) => browser.acquire(...args)) as BrowserRun["acquire"],
			quickAction: ((...args: Parameters<BrowserRun["quickAction"]>) =>
				browser.quickAction(...args)) as BrowserRun["quickAction"],
		},
		async stop() {
			controller.abort();
			await observing;
		},
	};
}

async function watchChatBrowser(
	browser: BrowserRun,
	viewer: GuestBrowserViewer,
	sessionId: string,
	signal: AbortSignal,
) {
	let activeTarget: string | undefined;
	let activeHost: string | undefined;
	let activeUrl: string | undefined;
	let refreshAt = 0;
	let previousUrls = new Map<string, string>();
	let pollDelay = TARGET_POLL_MS;
	async function clearView() {
		if (activeTarget === undefined) return;
		activeTarget = activeHost = activeUrl = undefined;
		await viewer.show(null);
	}
	while (!signal.aborted) {
		try {
			const targets = await browser.devtools.listTargets(sessionId);
			const pages = targets.filter(
				(tab) => tab.type === "page" && /^https?:\/\//.test(tab.url),
			);
			// Follow navigation even when it happens in an older tab. Keep the
			// current view until another page navigates or the current tab closes.
			const target =
				pages.find((tab) => previousUrls.get(tab.id) !== tab.url) ??
				pages.find((tab) => tab.id === activeTarget) ??
				pages[0];
			if (signal.aborted) break;
			if (target) {
				const host = new URL(target.url).hostname;
				const refresh = target.id !== activeTarget || Date.now() >= refreshAt;
				if (refresh) {
					const view = await browser.getLiveView(sessionId, {
						targetId: target.id,
						mode: "tab",
						guardrails: { mode: "readonly" },
						expiresInMs: VIEW_LIFETIME_MS,
					});
					if (signal.aborted) break;
					if (view.options.guardrails?.mode !== "readonly") break;
					activeUrl = GuestBrowserViewSchema.parse({
						url: view.devtoolsFrontendUrl,
						host,
					}).url;
					refreshAt = Date.now() + VIEW_LIFETIME_MS - 10_000;
				}
				if (activeUrl && (refresh || host !== activeHost)) {
					activeTarget = target.id;
					activeHost = host;
					await viewer.show({ url: activeUrl, host });
				}
			} else {
				await clearView();
			}
			previousUrls = new Map(pages.map((tab) => [tab.id, tab.url]));
			pollDelay = TARGET_POLL_MS;
		} catch {
			// A transient provider or delivery failure must not fail browsing.
			// Retry without the old link, which may no longer show the right tab.
			if (signal.aborted) break;
			await clearView().catch(() => undefined);
			pollDelay = Math.min(pollDelay * 2, MAX_TARGET_POLL_MS);
		}
		await scheduler.wait(pollDelay, { signal }).catch(() => undefined);
	}
	await clearView().catch(() => undefined);
}
