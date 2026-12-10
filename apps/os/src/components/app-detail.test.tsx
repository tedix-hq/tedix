import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import { WidgetPreviewFrame } from "./app-detail";

it("mounts the widget preview in an opaque-origin sandboxed iframe", () => {
	const html = renderToStaticMarkup(
		<WidgetPreviewFrame
			url="https://mcp-ui.tedix.dev/acme/r/preview?spec=abc"
			title="list_invoices widget preview"
		/>,
	);
	expect(html).toContain('sandbox="allow-scripts"');
	expect(html).not.toContain("allow-same-origin");
	expect(html).toContain('referrerPolicy="no-referrer"');
});
