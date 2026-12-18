import { describe, expect, it, vi } from "vite-plus/test";
import {
	inspectCmsProviderResources,
	readCmsContentRows,
	recoverDeletedCmsData,
} from "./cms-provider-resources";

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

const page = { table: "ec_posts", offset: 0, limit: 10 };

function cmsEnv(body: unknown, status = 200) {
	return {
		CMS: {
			fetch: vi.fn(async () => Response.json(body, { status })),
			connect: vi.fn(),
		},
		PLATFORM_SERVICE_TOKEN: "test-token",
	};
}

describe("CMS runtime replies", () => {
	it.each([200, 502])("reports status %i for JSON null", async (status) => {
		const env = cmsEnv(null, status);
		const message = `CMS runtime returned ${status}`;

		await expect(recoverDeletedCmsData(env, "example")).rejects.toThrow(
			message,
		);
		await expect(readCmsContentRows(env, "example")).rejects.toThrow(message);
	});

	it("keeps a runtime error message", async () => {
		const env = cmsEnv({ ok: false, error: "unknown content table" }, 404);

		await expect(readCmsContentRows(env, "example", page)).rejects.toThrow(
			"unknown content table",
		);
	});

	it("rejects invalid table counts and rows", async () => {
		await expect(
			readCmsContentRows(
				cmsEnv({ ok: true, tables: { ec_posts: "1" } }),
				"example",
			),
		).rejects.toThrow("CMS runtime returned 200");
		await expect(
			readCmsContentRows(cmsEnv({ ok: true, rows: [null] }), "example", page),
		).rejects.toThrow("CMS runtime returned 200");
	});

	it("accepts table counts and an empty page", async () => {
		await expect(
			readCmsContentRows(
				cmsEnv({ ok: true, tables: { ec_posts: 0 } }),
				"example",
			),
		).resolves.toMatchObject({ tables: { ec_posts: 0 } });
		await expect(
			readCmsContentRows(cmsEnv({ ok: true, rows: [] }), "example", page),
		).resolves.toMatchObject({ rows: [] });
	});
});
