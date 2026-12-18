import { expect, it, vi } from "vite-plus/test";
import { inspectCmsProviderResources } from "./cms-provider-resources";

it.each([
	{ body: "<html>Bad Gateway</html>", contentType: "text/html" },
	{ body: "null", contentType: "application/json" },
])(
	"reports the HTTP status for an unusable $contentType response",
	async ({ body, contentType }) => {
		const resources = await inspectCmsProviderResources(
			{
				CMS: {
					fetch: async () =>
						new Response(body, {
							status: 502,
							headers: { "Content-Type": contentType },
						}),
					connect: vi.fn(),
				},
				PLATFORM_SERVICE_TOKEN: "test-token",
			},
			"example",
		);

		expect(resources).toEqual({
			durableObject: {
				identifier: "EmDashDB:example",
				state: "unknown",
				error: "CMS resource service returned 502",
			},
			theme: {
				identifier: "cms-theme-example",
				state: "unknown",
				error: "CMS resource service returned 502",
			},
		});
	},
);
