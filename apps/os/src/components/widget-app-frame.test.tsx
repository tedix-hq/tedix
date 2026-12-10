import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { WidgetAppFrame, type WidgetAppFrameProps } from "./widget-app-frame";
import { createWidgetAppBridge } from "./widget-app-bridge";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());

describe("official bridge frame", () => {
	it("sandboxes the frame and hands it the resource only when the frame itself is ready", async () => {
		// Keep a stable Window without navigating to Happy DOM's localhost page.
		// Re-verified on happy-dom 21.0.3: assigning src still navigates and replaces contentWindow.
		vi.spyOn(HTMLIFrameElement.prototype, "src", "get").mockReturnValue(
			"about:blank",
		);
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		const props: WidgetAppFrameProps = {
			html: "<html>widget</html>",
			sandbox: {
				url: new URL("/sandbox_proxy.html", window.location.href),
				permissions: "allow-scripts allow-forms",
				csp: { connectDomains: [] },
			},
			createBridge: (context) =>
				createWidgetAppBridge(
					async () => ({ content: [] }),
					async () => ({}),
					context,
				),
			hostContext: { theme: "light" },
			toolResult: { content: [], structuredContent: [1, 2] },
			onError: vi.fn(),
		};
		try {
			await act(async () => root.render(<WidgetAppFrame {...props} />));
			const frame = node.querySelector("iframe")!;
			expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
			const post = vi
				.spyOn(frame.contentWindow!, "postMessage")
				.mockImplementation(() => {});
			const send = async (data: unknown, source = frame.contentWindow) => {
				await act(async () =>
					window.dispatchEvent(new MessageEvent("message", { source, data })),
				);
			};
			await send(
				{ jsonrpc: "2.0", method: "ui/notifications/sandbox-proxy-ready" },
				window,
			);
			expect(post).not.toHaveBeenCalled();
			await send({
				jsonrpc: "2.0",
				method: "ui/notifications/sandbox-proxy-ready",
			});
			expect(post.mock.calls[0]?.[0]).toMatchObject({
				method: "ui/notifications/sandbox-resource-ready",
				params: { html: props.html, csp: props.sandbox.csp },
			});
			await act(async () => root.unmount());
		} finally {
			node.remove();
		}
	});
});
