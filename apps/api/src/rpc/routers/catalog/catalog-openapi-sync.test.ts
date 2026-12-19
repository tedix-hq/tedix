import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";

const ownApp = {
	id: "app_own",
	organizationId: "org_acme",
	sourceAppId: null,
	metadata: null,
};

vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: vi.fn(
		async (_db: unknown, id: string, organizationId: string) =>
			id === ownApp.id && organizationId === ownApp.organizationId
				? ownApp
				: undefined,
	),
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getLinkedOpenApiCatalogSnapshot: vi.fn(async () => ({
		toolSource: "openapi",
	})),
}));

const { requireOpenApiImportAccess } = await import("./catalog-openapi-sync");

const tenant = {
	authType: "session",
	organizationId: "org_acme",
	db: {},
} as unknown as BaseContext;

async function refusal(appId: string) {
	const error = await requireOpenApiImportAccess(tenant, { appId }).then(
		() => null,
		(caught: { code?: string; message?: string }) => caught,
	);
	return { code: error?.code, message: error?.message };
}

it("refuses another organization's app exactly like a missing app", async () => {
	// app_other exists in org_globex; the tenant must not learn that.
	const foreign = await refusal("app_other");
	const missing = await refusal("app_missing");
	expect(foreign).toEqual({
		code: "NOT_FOUND",
		message: "App not found: app_other",
	});
	expect(missing).toEqual({
		code: "NOT_FOUND",
		message: "App not found: app_missing",
	});
	await expect(
		requireOpenApiImportAccess(tenant, { appId: "app_own" }),
	).resolves.toBeUndefined();
});
