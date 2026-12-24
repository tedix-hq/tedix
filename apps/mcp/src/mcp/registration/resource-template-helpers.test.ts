import { describe, expect, it } from "vite-plus/test";
import { generatedWidgetUnavailableReason } from "./resource-template-helpers";

describe("generated widget error descriptions", () => {
	it("reads the last nonempty paragraph as text with quoted attributes and comments", () => {
		const html = `<h1>Widget Unavailable</h1>
			<p>Failed to load widget</p>
			<p style="color: #666;"><strong title="two > one">404</strong> Not found &amp; unavailable</p>
			<p><!-- no visible text > here --></p>`;

		expect(generatedWidgetUnavailableReason(html)).toBe(
			"404 Not found & unavailable",
		);
	});

	it("ignores headings in HTML comments", () => {
		expect(
			generatedWidgetUnavailableReason(
				"<!-- <h1>Widget Unavailable</h1> --><p>Widget content</p>",
			),
		).toBeNull();
	});
});
