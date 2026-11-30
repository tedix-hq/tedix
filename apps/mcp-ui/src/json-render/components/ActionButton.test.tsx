/**
 * Rendered with `react-dom/server`, matching this app's testing idiom
 * (url-safety.test.tsx): the component is pure output for the props under
 * test, and press behavior is a spec-registered action, not component logic.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { ActionButtonComponent } from "./ActionButton";

const noop = () => {};

describe("ActionButtonComponent", () => {
	it("renders nothing without a label", () => {
		expect(
			renderToStaticMarkup(
				<ActionButtonComponent label={null} onPress={noop} />,
			),
		).toBe("");
	});

	it("renders a disabled action as a disabled button", () => {
		const html = renderToStaticMarkup(
			<ActionButtonComponent disabled label="Blocked" onPress={noop} />,
		);
		expect(html).toContain('type="button"');
		expect(html).toContain('disabled=""');
	});
});
