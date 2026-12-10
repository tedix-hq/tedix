vi.mock("@tedix/db/queries/app-records", () => ({
	getAppById: vi.fn(async () => ({ organizationId: "org_lark" })),
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import { describe, expect, it, vi } from "vite-plus/test";
import { indexContentDocument } from "./content-index";
import { getOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";

vi.mock("@tedix/db/queries/content-sources", () => ({
	upsertContentSourceDocument: vi.fn(async (_db, input) => ({
		...input,
		id: input.id,
	})),
	updateContentSourceDocumentProjection: vi.fn(async () => undefined),
}));

describe("content AI Search indexing", () => {
	it("checks residency on the supplied core client before any content leaves", async () => {
		const db = {} as never;
		const put = vi.fn();
		const get = vi.fn();
		const env = {
			DB: {
				prepare: vi.fn(() => {
					throw new Error("Wrong store");
				}),
			},
			CONTENT_CMS_BUCKET: { put } as never,
			CONTENT_AI_SEARCH: { get } as never,
		};
		vi.mocked(getOrganizationResidencyPolicy).mockResolvedValueOnce({
			mode: "eu",
		} as never);
		await expect(
			indexContentDocument(db, env, {
				appId: "5eed0040-0000-4000-8000-000000000040",
				appSlug: "guide",
				canonicalUrl: "https://example.com/guide",
				title: "Guide",
				contentType: "docs",
				visibility: "public",
				markdown: "# Guide",
			}),
		).rejects.toMatchObject({ code: "EU_PROVIDER_ROUTE_REQUIRED" });
		expect(getOrganizationResidencyPolicy).toHaveBeenLastCalledWith(
			db,
			"org_lark",
		);
		expect(env.DB.prepare).not.toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	});
});
