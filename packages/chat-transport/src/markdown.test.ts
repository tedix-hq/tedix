// @vitest-environment happy-dom
import { describe, expect, it } from "vite-plus/test";
import { renderMarkdown } from "./markdown";

function parse(html: string): HTMLElement {
	const root = document.createElement("div");
	root.innerHTML = html;
	return root;
}

describe("renderMarkdown", () => {
	it("keeps raw HTML literal everywhere", () => {
		const html = renderMarkdown(
			"<b onmouseover=x>hi</b> & <a href=javascript:1>x</a>",
		);
		const root = parse(html);
		expect(root.querySelector("b, a")).toBeNull();
		expect(root.textContent).toBe(
			"<b onmouseover=x>hi</b> & <a href=javascript:1>x</a>",
		);
	});

	it("links only https destinations with rel=noopener", () => {
		const root = parse(
			renderMarkdown(
				"[ok](https://example.com/a?b=1&c=2) [bad](javascript:alert(1)) [http](http://x.com) see https://auto.link/path.",
			),
		);
		const anchors = [...root.querySelectorAll("a")];
		expect(anchors.map((a) => a.getAttribute("href"))).toEqual([
			"https://example.com/a?b=1&c=2",
			"https://auto.link/path",
		]);
		for (const a of anchors) {
			expect(a.getAttribute("rel")).toBe("noopener noreferrer");
			expect(a.getAttribute("target")).toBe("_blank");
		}
		expect(root.textContent).toContain("[bad](javascript:alert(1))");
		expect(root.textContent).toContain("[http](http://x.com)");
	});
});
