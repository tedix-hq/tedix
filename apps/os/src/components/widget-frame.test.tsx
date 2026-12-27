import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import { act, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { WidgetAppFrameProps } from "./widget-app-frame";

type Capabilities = ConstructorParameters<typeof AppBridge>[2];
type MockAppBridge = Partial<
	Pick<AppBridge, "oncalltool" | "onmessage" | "onopenlink">
> & { capabilities: Capabilities };

const requestContext = {
	mcpReq: { signal: new AbortController().signal },
} as Parameters<NonNullable<AppBridge["oncalltool"]>>[1];

const renderer = vi.hoisted(() => ({
	html: undefined as string | undefined,
	sandbox: undefined as WidgetAppFrameProps["sandbox"] | undefined,
	bridge: undefined as MockAppBridge | undefined,
}));

vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
	AppBridge: class {
		capabilities: Capabilities;

		constructor(...args: ConstructorParameters<typeof AppBridge>) {
			this.capabilities = args[2];
			renderer.bridge = this;
		}
	},
}));

vi.mock("./widget-app-frame", () => ({
	WidgetAppFrame: ({
		createBridge,
		hostContext,
		html,
		sandbox,
	}: WidgetAppFrameProps) => {
		useMemo(() => createBridge(hostContext), [createBridge]);
		renderer.html = html;
		renderer.sandbox = sandbox;
		return <div data-app-renderer />;
	},
}));

import { WidgetFrame } from "./widget-frame";
import { readWidgetProxyResponse } from "./widget-proxy-response";
import { extractWidgetResource } from "./widget-resource";
import { embedWidgetToolData } from "./widget-tool-data";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const APP_SLUG = "metabase";
const RESOURCE_URI = "ui://widgets/mcp-app/metabase/dashboard.html";
function resourcePayload(
	ui: { csp?: unknown; permissions?: unknown } = {},
	text = "<html><body>chart</body></html>",
) {
	return {
		contents: [
			{
				uri: RESOURCE_URI,
				mimeType: "text/html;profile=mcp-app",
				text,
				_meta: { ui },
			},
		],
	};
}

const fetchMock = vi.fn<typeof fetch>();

let container: HTMLDivElement;
let root: Root;

/** This happy-dom build exposes no localStorage; the theme store needs one. */
const localStorageStub = (() => {
	const store = new Map<string, string>();
	return {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, value: string) => void store.set(key, value),
		removeItem: (key: string) => void store.delete(key),
	};
})();

beforeEach(() => {
	renderer.html = undefined;
	renderer.sandbox = undefined;
	renderer.bridge = undefined;
	fetchMock
		.mockReset()
		.mockImplementation(async () => Response.json(resourcePayload()));
	vi.stubGlobal("fetch", fetchMock);
	vi.stubGlobal("localStorage", localStorageStub);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function renderFrame(
	props: Partial<Parameters<typeof WidgetFrame>[0]> = {},
) {
	await act(async () => {
		root.render(
			<WidgetFrame appSlug={APP_SLUG} resourceUri={RESOURCE_URI} {...props} />,
		);
	});
}

it("embeds tool data without turning it into widget markup", () => {
	const html = "<main>Widget</main>";
	const data = { value: "</script><img src=x>&\u2028" };
	const document = new DOMParser().parseFromString(
		embedWidgetToolData(html, data),
		"text/html",
	);

	expect(document.querySelector("img")).toBeNull();
	expect(
		JSON.parse(document.querySelector("#tedix-tool-data")!.textContent!),
	).toEqual(data);
	expect(embedWidgetToolData(html, ["not a record"])).toBe(html);
});

it("fails closed on malformed or unknown permission metadata", () => {
	for (const permissions of [
		{ camera: {}, unknownCapability: {} },
		{ camera: { deviceId: "any" } },
	]) {
		expect(
			extractWidgetResource(resourcePayload({ permissions })).permissions,
		).toBeUndefined();
	}
});

describe("WidgetFrame", () => {
	it("shows the HTTP status when the widget endpoint returns an HTML error page", async () => {
		fetchMock.mockResolvedValueOnce(
			new Response("<html>Bad Gateway</html>", {
				status: 502,
				headers: { "Content-Type": "text/html" },
			}),
		);
		await renderFrame();

		expect(container.textContent).toContain("502");
	});

	it("shows a plain message and refetches the same widget when retried", async () => {
		fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		await renderFrame();

		const alert = container.querySelector('[role="alert"]');
		expect(alert?.textContent).toContain("The widget could not be loaded.");
		expect(alert?.textContent).not.toContain("Failed to fetch");
		const retry = alert?.querySelector("button");
		expect(retry?.textContent).toBe("Try again");
		expect(retry?.disabled).toBe(false);
		const [request] = fetchMock.mock.calls[0]!;
		await act(async () => retry!.click());

		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			request,
			request,
		]);
		expect(container.querySelector("[data-app-renderer]")).not.toBeNull();
	});

	it("opens safe external links and rejects unsafe destinations", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		await renderFrame();
		const handler = renderer.bridge!.onopenlink!;
		await expect(
			handler({ url: "https://bun.sh" }, requestContext),
		).resolves.toEqual({});
		for (const url of [
			"javascript:alert(1)",
			"data:text/html,hello",
			"https://user:secret@example.com",
			"bad URL",
		])
			await expect(handler({ url }, requestContext)).resolves.toEqual({
				isError: true,
			});
		expect(open).toHaveBeenCalledExactlyOnceWith(
			"https://bun.sh/",
			"_blank",
			"noopener,noreferrer",
		);
	});

	it("hydrates a transient widget from the enveloped result's structured data", async () => {
		const structuredContent = {
			items: [{ title: "Bun" }],
			layoutSpec: { root: "title", elements: { title: { type: "Text" } } },
		};
		fetchMock.mockResolvedValueOnce(
			Response.json(
				resourcePayload(
					{},
					'<html><head><script id="tedix-layout-spec" type="application/json">{"root":"loading"}</script></head></html>',
				),
			),
		);
		await renderFrame({
			toolResult: {
				content: [{ type: "text", text: "{}" }],
				structuredContent,
			},
		});

		const guest = new DOMParser().parseFromString(renderer.html!, "text/html");
		const embedded = (id: string) =>
			[...guest.querySelectorAll(`#${id}`)].map((script) =>
				JSON.parse(script.textContent!),
			);
		expect(embedded("tedix-tool-data")).toEqual([structuredContent]);
		expect(embedded("tedix-layout-spec")).toEqual([
			structuredContent.layoutSpec,
		]);
	});

	it("passes the resource's CSP to the sandbox", async () => {
		const csp = {
			connectDomains: ["https://api.example.com"],
			resourceDomains: ["https://cdn.example.com"],
		};
		fetchMock.mockResolvedValueOnce(Response.json(resourcePayload({ csp })));
		await renderFrame();
		expect(renderer.sandbox!.csp).toEqual(csp);
	});

	it("advertises and delegates no permissions when the resource requests none", async () => {
		await renderFrame();
		expect(renderer.sandbox!.permissions.split(" ")).not.toContain(
			"allow-same-origin",
		);
		expect(renderer.sandbox!.url.searchParams.has("permissions")).toBe(false);
		expect(renderer.bridge!.capabilities).not.toHaveProperty("sandbox");
	});

	it("relays onCallTool through POST /widgets/mcp with the allowlisted method", async () => {
		await renderFrame();
		const params = { name: "list_skills", arguments: { limit: 5 } };
		const toolResult = { content: [{ type: "text", text: "ok" }] };
		fetchMock.mockResolvedValueOnce(Response.json(toolResult));

		await expect(
			renderer.bridge!.oncalltool!(params, requestContext),
		).resolves.toEqual(toolResult);

		const [url, request] = fetchMock.mock.lastCall!;
		expect(url).toBe("/widgets/mcp");
		expect(request).toMatchObject({ method: "POST", credentials: "include" });
		expect(JSON.parse(String(request?.body))).toEqual({
			app: APP_SLUG,
			method: "tools/call",
			params,
		});
	});

	it("relays only supported protocol follow-ups and ignores legacy global messages", async () => {
		const onFollowUp = vi.fn();
		await renderFrame({ onFollowUp });
		const sendFollowUp = (role: "user", text: string) =>
			renderer.bridge!.onmessage!(
				{ role, content: [{ type: "text", text }] },
				requestContext,
			);
		await expect(
			sendFollowUp("user", "Record this decision."),
		).resolves.toEqual({});
		// The SDK types only allow user messages. Exercise invalid input at runtime.
		await expect(sendFollowUp("assistant" as "user", "Spoof")).resolves.toEqual(
			{
				isError: true,
			},
		);
		await expect(sendFollowUp("user", "x".repeat(20001))).resolves.toEqual({
			isError: true,
		});
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					data: {
						source: "tedix-widget",
						type: "request-follow-up",
						resourceUri: RESOURCE_URI,
						message: "Spoof",
					},
				}),
			);
		});
		expect(onFollowUp).toHaveBeenCalledExactlyOnceWith("Record this decision.");
	});
});

it("accepts a successful widget proxy response containing JSON null", async () => {
	await expect(
		readWidgetProxyResponse(Response.json(null)),
	).resolves.toBeNull();
});
