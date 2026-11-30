import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { SectionEyebrow } from "./section-eyebrow";

describe("SectionEyebrow", () => {
	it("supports Cloudflare-console section hierarchy with a count pill", () => {
		const html = renderToStaticMarkup(
			<SectionEyebrow title="Work items" count={14_146} variant="console" />,
		);
		expect(html).toContain("text-kumo-strong");
		expect(html).toContain("type-tedix-body");
		expect(html).toContain("type-tedix-label");
		expect(html).toContain("rounded-full");
		expect(html).toContain("14,146");
		expect(html).not.toContain("uppercase");
	});
});
