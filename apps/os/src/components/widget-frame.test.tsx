import { act, useMemo } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

interface MockAppBridge {
	constructorArgs: unknown[];
	oncalltool?: (params: unknown) => Promise<unknown>;
	onmessage?: (params: unknown) => Promise<unknown>;
	onopenlink?: (params: unknown) => Promise<unknown>;
	onupdatemodelcontext?: (params: unknown) => Promise<unknown>;
	setHostContext: ReturnType<typeof vi.fn>;
	close: ReturnType<typeof vi.fn>;
}

const renderer = vi.hoisted(() => ({
	/** Props captured from the most recent AppFrame render. */
	props: null as Record<string, unknown> | null,
	bridges: [] as MockAppBridge[],
}));

vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
	AppBridge: class MockAppBridge {
		constructorArgs: unknown[];
		oncalltool?: (params: unknown) => Promise<unknown>;
		onmessage?: (params: unknown) => Promise<unknown>;
		onopenlink?: (params: unknown) => Promise<unknown>;
		onupdatemodelcontext?: (params: unknown) => Promise<unknown>;
		setHostContext = vi.fn();
		close = vi.fn(async () => {});

		constructor(...args: unknown[]) {
			this.constructorArgs = args;
			renderer.bridges.push(this);
		}
	},
}));

vi.mock("./widget-app-frame", () => ({
	WidgetAppFrame: (props: Record<string, unknown>) => {
		useMemo(
			() =>
				(props.createBridge as (context: unknown) => unknown)(
					props.hostContext,
				),
			[props.createBridge],
		);
		renderer.props = props;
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
const WIDGET_HTML = "<html><body>chart</body></html>";
const WIDGET_CSP = {
	connectDomains: ["https://api.tedix.dev"],
	resourceDomains: ["https://cdn.tedix.dev"],
};

function resourcePayload(permissions?: unknown) {
	return {
		contents: [
			{
				uri: RESOURCE_URI,
				mimeType: "text/html;profile=mcp-app",
				text: WIDGET_HTML,
				_meta: { ui: { csp: WIDGET_CSP, permissions } },
			},
		],
	};
}

function jsonResponse(body: unknown, status = 200) {
	return {
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
	} as Response;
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
	renderer.props = null;
	renderer.bridges.length = 0;
	fetchMock.mockReset();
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
});

async function renderFrame(
	props: Partial<Parameters<typeof WidgetFrame>[0]> = {},
) {
	await act(async () => {
		root.render(
			<WidgetFrame appSlug={APP_SLUG} resourceUri={RESOURCE_URI} {...props} />,
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("embedWidgetToolData", () => {
	it("escapes markup-significant JSON and ignores non-record results", () => {
		const html = "<main>Widget</main>";
		const embedded = embedWidgetToolData(html, {
			value: "</script><img src=x>&\u2028",
		});
		expect(embedded).not.toContain("</script><img");
		expect(embedded).toContain(
			"\\u003c/script\\u003e\\u003cimg src=x\\u003e\\u0026\\u2028",
		);
		expect(embedWidgetToolData(html, ["not", "a", "record"])).toBe(html);
	});
});

describe("extractWidgetResource", () => {
	it("fails closed on malformed or unknown permission metadata", () => {
		expect(
			extractWidgetResource(
				resourcePayload({ camera: {}, unknownCapability: {} }),
			).permissions,
		).toBeUndefined();
		expect(
			extractWidgetResource(resourcePayload({ camera: { deviceId: "any" } }))
				.permissions,
		).toBeUndefined();
	});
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
		fetchMock
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValueOnce(jsonResponse(resourcePayload()));
		await renderFrame();

		expect(container.textContent).toContain("The widget could not be loaded.");
		expect(container.textContent).not.toContain("Failed to fetch");
		const retry = container.querySelector("button");
		expect(retry?.textContent).toBe("Retry");
		await act(async () => retry?.click());

		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[1]?.[0]).toBe(fetchMock.mock.calls[0]?.[0]);
		expect(container.querySelector("[data-app-renderer]")).not.toBeNull();
	});

	it("handles advertised external links and rejects unsafe destinations", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse(resourcePayload()));
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		try {
			await renderFrame();
			const handler = renderer.bridges.at(-1)!.onopenlink!;
			await expect(handler({ url: "https://bun.sh" })).resolves.toEqual({});
			expect(open).toHaveBeenCalledExactlyOnceWith(
				"https://bun.sh/",
				"_blank",
				"noopener,noreferrer",
			);
			for (const url of [
				"javascript:alert(1)",
				"data:text/html,hello",
				"https://user:secret@example.com",
				"bad URL",
			])
				await expect(handler({ url })).resolves.toEqual({ isError: true });
			expect(open).toHaveBeenCalledTimes(1);
		} finally {
			open.mockRestore();
		}
	});

	it("advertises and delegates no permissions when the resource requests none", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse(resourcePayload()));
		await renderFrame();
		const sandbox = renderer.props?.sandbox as { url: URL };
		expect(sandbox.url.searchParams.has("permissions")).toBe(false);
		expect(renderer.bridges.at(-1)?.constructorArgs[2]).not.toHaveProperty(
			"sandbox",
		);
	});

	it("relays onCallTool through POST /widgets/mcp with the allowlisted method", async () => {
		fetchMock.mockResolvedValueOnce(jsonResponse(resourcePayload()));
		await renderFrame();
		const onCallTool = renderer.bridges.at(-1)?.oncalltool as (
			params: unknown,
			extra: unknown,
		) => Promise<unknown>;
		const toolResult = { content: [{ type: "text", text: "ok" }] };
		fetchMock.mockResolvedValueOnce(jsonResponse(toolResult));
		const result = await onCallTool(
			{
				name: "list_skills",
				arguments: { limit: 5 },
			},
			{ mcpReq: { signal: undefined } },
		);
		expect(result).toEqual(toolResult);
		expect(fetchMock).toHaveBeenLastCalledWith(
			"/widgets/mcp",
			expect.objectContaining({
				method: "POST",
				credentials: "include",
				body: JSON.stringify({
					app: APP_SLUG,
					method: "tools/call",
					params: { name: "list_skills", arguments: { limit: 5 } },
				}),
			}),
		);
	});

	it("relays only supported protocol follow-ups and ignores legacy global messages", async () => {
		fetchMock.mockResolvedValue(jsonResponse(resourcePayload()));
		const onFollowUp = vi.fn();
		await renderFrame({ onFollowUp });
		const handler = renderer.bridges.at(-1)?.onmessage;
		expect(handler).toBeTypeOf("function");
		await expect(
			handler?.({
				role: "user",
				content: [{ type: "text", text: "Record this decision." }],
			}),
		).resolves.toEqual({});
		expect(onFollowUp).toHaveBeenCalledWith("Record this decision.");
		await expect(
			handler?.({
				role: "assistant",
				content: [{ type: "text", text: "Spoof" }],
			}),
		).resolves.toEqual({ isError: true });
		await expect(
			handler?.({
				role: "user",
				content: [{ type: "text", text: "x".repeat(20001) }],
			}),
		).resolves.toEqual({ isError: true });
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
		expect(onFollowUp).toHaveBeenCalledTimes(1);
	});
});

it("accepts a successful widget proxy response containing JSON null", async () => {
	await expect(
		readWidgetProxyResponse(Response.json(null)),
	).resolves.toBeNull();
});
