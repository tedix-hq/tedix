import { afterEach, expect, it, vi } from "vite-plus/test";
import { checkCmsTemplateUpstreamState } from "./cms-template-upstream";

afterEach(() => vi.unstubAllGlobals());

it.each([
	{
		name: "an object in place of the template list",
		templates: { message: "Unexpected response body" },
		head: { sha: "a".repeat(40) },
	},
	{
		name: "a commit with no SHA",
		templates: [],
		head: {},
	},
])(
	"rejects $name as an unexpected upstream response",
	async ({ templates, head }) => {
		vi.stubGlobal("fetch", async (url: string) =>
			Response.json(url.includes("/commits/") ? head : templates),
		);

		await expect(
			checkCmsTemplateUpstreamState({ readUpstreamFile: async () => null }),
		).rejects.toThrow(/^Unexpected upstream response$/);
	},
);
