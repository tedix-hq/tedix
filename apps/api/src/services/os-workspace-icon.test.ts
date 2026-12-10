import { describe, expect, it } from "vite-plus/test";
import { checkOsWorkspaceIcon, unsafeSvgReason } from "./os-workspace-icon";

const svg = (body: string, attrs = "") =>
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"${attrs}>${body}</svg>`;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("unsafeSvgReason", () => {
	it("accepts a plain single-colour brand icon", () => {
		expect(
			unsafeSvgReason(
				svg(
					'<title>Example</title><path fill="#FF4500" d="M12 0A12 12 0 1 0 24 12 12 12 0 0 0 12 0z"/>',
					' role="img"',
				),
			),
		).toBeNull();
	});

	it.each([
		["a script element", svg("<script>alert(1)</script>")],
		["an event handler", svg('<path d="M0 0" onload="alert(1)"/>')],
		[
			"embedded HTML",
			svg(
				'<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
			),
		],
		[
			"a javascript link",
			svg('<a href="javascript:alert(1)"><path d="M0 0"/></a>'),
		],
		[
			"an external use reference",
			svg('<use href="https://evil.example/x.svg#a"/>'),
		],
		[
			"an entity-encoded CSS url",
			svg('<rect style="fill:u&#114;l(https://evil.example/a)"/>'),
		],
		["a DOCTYPE with entities", `<!DOCTYPE svg [<!ENTITY x "y">]>${svg("")}`],
	])("rejects %s", (_label, source) => {
		expect(unsafeSvgReason(source)).toEqual(expect.any(String));
	});
});

describe("checkOsWorkspaceIcon", () => {
	it("rejects bytes that do not match the declared type", () => {
		const html = bytes("<html><script>alert(1)</script></html>");
		expect(checkOsWorkspaceIcon(html, "image/png").ok).toBe(false);
		expect(checkOsWorkspaceIcon(html, "image/svg+xml").ok).toBe(false);
	});
});
