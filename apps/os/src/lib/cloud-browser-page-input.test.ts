import { afterEach, expect, it, vi } from "vite-plus/test";
import { createCloudBrowserPageInput } from "./cloud-browser-page-input";

const viewUrl = `https://live.browser.run/ui/view?mode=full&wss=${encodeURIComponent(
	"live.browser.run/api/devtools/browser/b1/page/front?jwt=key",
)}`;
const sent: { url: string; method: string; sessionId?: string }[] = [];
const sockets: FakeSocket[] = [];

/** A browser with one tab behind and one in front. */
class FakeSocket extends EventTarget {
	static OPEN = 1;
	readyState = 1;
	constructor(public url: string) {
		super();
		sockets.push(this);
		queueMicrotask(() => this.dispatchEvent(new Event("open")));
	}
	close() {
		this.readyState = 3;
		this.dispatchEvent(new Event("close"));
	}
	send(raw: string) {
		const { id, method, params, sessionId } = JSON.parse(raw);
		sent.push({ url: this.url, method, sessionId });
		const result = {
			"Target.getTargets": {
				targetInfos: ["behind", "front"].map((targetId) => ({
					targetId,
					type: "page",
				})),
			},
			"Target.attachToTarget": { sessionId: params.targetId },
			"Runtime.evaluate": {
				result: {
					value: {
						visible: sessionId === "front",
						field: "password",
						width: 780,
						height: 493,
					},
				},
			},
		}[method as string];
		queueMicrotask(() =>
			this.dispatchEvent(
				new MessageEvent("message", {
					data: JSON.stringify({ id, result: result ?? {} }),
				}),
			),
		);
	}
}

afterEach(() => {
	vi.unstubAllGlobals();
	sent.length = 0;
	sockets.length = 0;
});

it("types only into the tab the person sees", async () => {
	vi.stubGlobal("WebSocket", FakeSocket);
	const input = createCloudBrowserPageInput(async () => viewUrl);
	expect(await input.type("secret")).toBe("password");
	expect(sent.filter(({ method }) => method === "Input.insertText")).toEqual([
		{
			url: "wss://live.browser.run/api/devtools/browser/b1?jwt=key",
			method: "Input.insertText",
			sessionId: "front",
		},
	]);
});

it("sends nothing once control ends while it is still connecting", async () => {
	vi.stubGlobal("WebSocket", FakeSocket);
	let answer = (_: string) => {};
	const input = createCloudBrowserPageInput(
		() => new Promise<string>((resolve) => (answer = resolve)),
	);
	const typed = input.type("secret");
	await Promise.resolve();
	await Promise.resolve();
	input.close();
	answer(viewUrl);
	await expect(typed).rejects.toThrow();
	expect(sent).toEqual([]);
	expect(sockets.every(({ readyState }) => readyState === 3)).toBe(true);
});
