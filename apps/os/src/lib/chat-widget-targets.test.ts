import { describe, expect, it } from "vite-plus/test";
import { chatWidgetTargetsFromMetadata } from "./chat-widget-targets";

it("rejects non-widget and malformed resources", () => {
	expect(
		chatWidgetTargetsFromMetadata({
			_meta: { ui: { resourceUri: "https://untrusted.example/widget" } },
			other: { resourceUri: "ui://widgets/mcp-app/Bad!/chart.html" },
		}),
	).toEqual([]);
});

describe("widget provenance", () => {
	const target = "ui://widgets/mcp-app/metabase/dashboard.html";

	it("refuses a widget whose declared app disagrees with its producer", () => {
		expect(
			chatWidgetTargetsFromMetadata({
				delegatedResult: {
					widgets: [{ resourceUri: target, producedByAppSlug: "acme" }],
				},
			}),
		).toEqual([]);
	});

	it("does not rediscover a rejected resource in its nested result", () => {
		expect(
			chatWidgetTargetsFromMetadata({
				delegatedResult: {
					widgets: [
						{
							resourceUri: target,
							producedByAppSlug: "acme",
							toolResult: { _meta: { ui: { resourceUri: target } } },
						},
					],
				},
			}),
		).toEqual([]);
	});
});
