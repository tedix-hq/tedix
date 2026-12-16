import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import { AppToolRow } from "./app-tool-row";
import { WidgetPreviewFrame } from "./app-widget-preview";

it("labels tool badges in plain words with an explanation", () => {
	const tool = {
		id: "tool-1",
		toolId: "list_invoices",
		title: "list_invoices",
		description: null,
		authRequired: true,
		enabled: true,
		widgetKey: null,
		widgetRoute: null,
		outputTemplate: null,
		meta: null,
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: true,
		},
	} as unknown as AppTool;
	const html = renderToStaticMarkup(<AppToolRow tool={tool} appSlug="acme" />);
	expect(html).toContain(">Safe to repeat<");
	expect(html).toContain(">Reaches outside services<");
	expect(html).toContain(">Needs sign-in<");
	expect(html).toContain(
		'title="Running it again with the same input has no extra effect."',
	);
	expect(html).not.toMatch(/>(Idempotent|Open world|Auth)</);
});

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
