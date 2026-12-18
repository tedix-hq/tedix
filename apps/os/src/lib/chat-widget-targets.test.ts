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

	it("returns the normalized resource URI used to identify the app", () => {
		expect(
			chatWidgetTargetsFromMetadata({
				resourceUri: "ui://widgets/mcp-app/metabase/views/../dashboard.html",
				producedByAppSlug: "metabase",
			}),
		).toEqual([{ appSlug: "metabase", resourceUri: target }]);
	});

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

	it("keeps nested widget references scoped to the producing app", () => {
		const ownResource = "ui://widgets/mcp-app/acme/chart.html";
		const toolInput = { widgets: [{ resourceUri: target }] };
		const toolResult = { _meta: { ui: { resourceUri: target } } };

		expect(
			chatWidgetTargetsFromMetadata({
				delegatedResult: {
					widgets: [
						{
							resourceUri: ownResource,
							producedByAppSlug: "acme",
							toolInput,
							toolResult,
						},
					],
				},
			}),
		).toEqual([
			{
				appSlug: "acme",
				resourceUri: ownResource,
				toolInput,
				toolResult,
			},
		]);
	});
});
