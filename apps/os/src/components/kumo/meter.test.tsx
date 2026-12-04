import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { setOsFormattingPreferences } from "@/lib/format";

import { Meter } from "./meter";

afterEach(() => setOsFormattingPreferences({ locale: null, timezone: null }));

describe("Kumo Meter adapter", () => {
	it.each([0, 35, 100])("names a bounded reading at %s percent", (value) => {
		const html = renderToStaticMarkup(
			<Meter label="Daily token capacity used" value={value} />,
		);

		expect(html).toContain('role="meter"');
		expect(html).toContain('aria-label="Daily token capacity used"');
		expect(html).toContain('aria-valuemin="0"');
		expect(html).toContain('aria-valuemax="100"');
		expect(html).toContain(`aria-valuenow="${value}"`);
		expect(html).toContain(`aria-valuetext="${value}%"`);
	});

	it("names a dense reading before its hidden caption mounts", () => {
		const html = renderToStaticMarkup(
			<Meter hideLabel label="Trace proof coverage" value={65} />,
		);

		expect(html).toContain('role="meter"');
		expect(html).toContain('aria-label="Trace proof coverage"');
		expect(html).toContain('aria-valuetext="65%"');
		expect(html).not.toContain('role="progressbar"');
	});

	it("keeps localized value text accessible when the visible value is hidden", () => {
		setOsFormattingPreferences({ locale: "de-DE", timezone: null });
		const html = renderToStaticMarkup(
			<Meter label="Credit usage" value={12.3} showValue={false} />,
		);

		expect(html).toContain('aria-valuetext="12,3\u00a0%"');
		expect(html).not.toContain(">12,3\u00a0%<");
		expect(
			renderToStaticMarkup(<Meter label="Credit usage" value={12.3} />),
		).toContain(">12,3\u00a0%<");
	});
});
