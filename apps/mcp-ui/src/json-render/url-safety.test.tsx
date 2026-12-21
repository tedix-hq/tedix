import { StateProvider } from "@json-render/react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { AnswerBlockComponent } from "./components/AnswerBlock";
import { ContentCardComponent } from "./components/ContentCard";
import { KeyValuePanelComponent } from "./components/KeyValuePanel";
import { ProductCardComponent } from "./components/ProductCard";

function render(element: ReactElement): string {
	return renderToStaticMarkup(
		<StateProvider initialState={{}}>{element}</StateProvider>,
	);
}

// safe-url.test.ts covers scheme obfuscation. Check each component's rendered fallback.
const target = /\s(?:href|src|action|formaction)=/i;
const hostileLink = "java\nscript:alert(1)";
const hostileImage = "data:text/html,<script>alert(1)</script>";

describe("spec URL safety", () => {
	it("ProductCard keeps the title without a hostile CTA or image target", () => {
		const html = render(
			<ProductCardComponent
				title="Widget"
				url={hostileLink}
				ctaLabel="Buy"
				image={hostileImage}
			/>,
		);
		expect(html).not.toMatch(target);
		expect(html).toContain(">Widget<");
	});

	it("ContentCard drops rejected thumbnails and uses a non-link wrapper", () => {
		const html = render(
			<ContentCardComponent
				title="Article"
				url={hostileLink}
				thumbnail={hostileImage}
			/>,
		);
		expect(html).not.toMatch(target);
		expect(html).not.toMatch(/<(?:a|img)\b/);
		expect(html).toContain("Article");
	});

	it("ContentCard renders an allowed thumbnail", () => {
		const html = render(
			<ContentCardComponent
				title="Article"
				thumbnail="https://cdn.example.com/article.png"
			/>,
		);
		expect(html).toContain('src="https://cdn.example.com/article.png"');
	});

	it("AnswerBlock keeps the citation without a hostile URL", () => {
		const html = render(
			<AnswerBlockComponent
				answer="Because."
				sources={[{ title: "Reference", url: hostileLink, snippet: null }]}
			/>,
		);
		expect(html).not.toMatch(target);
		expect(html).toContain("Reference");
	});

	it("KeyValuePanel renders a hostile item href as plain text", () => {
		const html = render(
			<KeyValuePanelComponent
				items={[
					{
						label: "Website",
						value: "example.com",
						href: "vbscript:msgbox(1)",
					},
				]}
			/>,
		);
		expect(html).not.toMatch(target);
		expect(html).not.toMatch(/<a\b/);
		expect(html).toContain("example.com");
	});

	it("ProductCard preserves HTTPS links and images", () => {
		const html = render(
			<ProductCardComponent
				title="Widget"
				url="https://shop.example.com/p/1"
				ctaLabel="Buy"
				image="https://cdn.example.com/p1.png"
			/>,
		);
		expect(html).toContain('href="https://shop.example.com/p/1"');
		expect(html).toContain('src="https://cdn.example.com/p1.png"');
	});
});
