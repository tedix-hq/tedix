import { expect, it } from "vite-plus/test";
import { MCP_APP_ORIGIN, resolveWidgetFrameSource } from "./widget-frame";

const HOST = {
	pageHref: "https://shop.example.com/cart?step=2",
	pageOrigin: "https://shop.example.com",
};
/** A host page that is itself sandboxed reports the literal origin "null". */
const SANDBOXED_HOST = { ...HOST, pageOrigin: "null" };

it("admits only the MCP app origin and the host's own origin into the scripted frame", () => {
	expect(resolveWidgetFrameSource(`${MCP_APP_ORIGIN}/acme/r/x`, HOST)).toBe(
		`${MCP_APP_ORIGIN}/acme/r/x`,
	);
	expect(resolveWidgetFrameSource("/widgets/cart", HOST)).toBe(
		"https://shop.example.com/widgets/cart",
	);
	for (const refused of [
		"https://mcp-ui.tedix.dev.evil.example/r",
		"https://evil.example/mcp-ui.tedix.dev",
		"http://mcp-ui.tedix.dev/acme/r/x",
		"https://evil.example/x",
		"",
		42,
	]) {
		expect(resolveWidgetFrameSource(refused, HOST)).toBeNull();
	}
});

// The vulnerability this module closed: javascript: and data: URLs report
// origin "null", as does a sandboxed host page, so the old origin comparison
// admitted them into an allow-scripts iframe.
it("refuses opaque-origin URLs even when the host page is itself sandboxed", () => {
	for (const host of [HOST, SANDBOXED_HOST]) {
		expect(resolveWidgetFrameSource("javascript:alert(1)", host)).toBeNull();
		expect(
			resolveWidgetFrameSource("data:text/html,<script>x()</script>", host),
		).toBeNull();
	}
	expect(resolveWidgetFrameSource("/widgets/cart", SANDBOXED_HOST)).toBeNull();
});
