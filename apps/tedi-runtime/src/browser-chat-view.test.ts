import assert from "node:assert/strict";
import type { GuestBrowserView } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { observeChatBrowser } from "./browser-chat-view";

const page = { id: "page", type: "page", url: "https://example.com/" };
const view = { url: "https://live.browser.run/ui/view", host: "example.com" };

async function observePolls(results: ("page" | "failure")[]) {
	const delays: number[] = [];
	const views: (GuestBrowserView | null)[] = [];
	const finished = Promise.withResolvers<void>();
	const browser = {
		fetch: async () => ({ status: 101 }),
		acquire() {},
		quickAction() {},
		devtools: {
			async listTargets() {
				if (results[delays.length] === "failure") throw new Error("CDP closed");
				return [page];
			},
		},
		async getLiveView() {
			return {
				options: { guardrails: { mode: "readonly" } },
				devtoolsFrontendUrl: view.url,
			};
		},
	} as unknown as BrowserRun;
	Object.defineProperty(globalThis, "scheduler", {
		configurable: true,
		value: {
			async wait(delay: number, { signal }: { signal: AbortSignal }) {
				delays.push(delay);
				if (delays.length === results.length) {
					finished.resolve();
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve(), { once: true }),
					);
				}
			},
		},
	});
	const observer = observeChatBrowser(browser, {
		async show(value) {
			views.push(value);
		},
	});
	try {
		await observer.binding.fetch(
			"https://browser.run/v1/devtools/browser/test",
		);
		await finished.promise;
	} finally {
		await observer.stop();
		Reflect.deleteProperty(globalThis, "scheduler");
	}
	return { delays, views };
}

assert.deepEqual(await observePolls(Array(7).fill("failure")), {
	delays: [500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000],
	views: [],
});

assert.deepEqual(
	await observePolls([
		"page",
		"failure",
		"failure",
		"page",
		"failure",
		"failure",
	]),
	{
		delays: [250, 500, 1_000, 250, 500, 1_000],
		views: [view, null, view, null],
	},
);

assert.deepEqual(await observePolls(["page"]), {
	delays: [250],
	views: [view, null],
});
