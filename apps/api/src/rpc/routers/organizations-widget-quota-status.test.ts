import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { bindTestContexts } from "../test-context";

const mocks = vi.hoisted(() => ({
	getOrganizationById: vi.fn(),
	listOrganizationWidgetQuotaStatus: vi.fn(),
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
}));
vi.mock("@tedix/db/queries/organizations/widget-quota", () => ({
	listOrganizationWidgetQuotaStatus: mocks.listOrganizationWidgetQuotaStatus,
}));

import { organizationsContractRouter } from "./organizations";

const ORGANIZATION_ID = "5eed0026-0000-4000-8000-000000000027";

const { userContext } = bindTestContexts({
	organizationId: ORGANIZATION_ID,
	url: "https://api.tedix.test/rpc/organizations",
	user: { permissions: ["settings:manage"], userRole: "owner" },
});

/**
 * A background tedi run reaches apps/api through the MCP edge service binding,
 * which forwards the tedi id and the capability scopes resolved from D1.
 */
function tediContext(tediScopes: string[]): BaseContext {
	return {
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Org-Id": ORGANIZATION_ID,
			"X-Tedix-Tedi-Id": "d3b0f0a2-51f6-4a7e-9a36-2a8f1f0b1f11",
			...(tediScopes.length > 0
				? { "X-Tedix-Tedi-Scopes": tediScopes.join(" ") }
				: {}),
		}),
		url: new URL("https://api.tedix.test/rpc/organizations"),
	} as unknown as BaseContext;
}

const ROWS = [
	{
		id: "org-set",
		slug: "quota-set",
		name: "Quota set",
		visitorTurnsPerHour: 20,
		originTurnsPerHour: 500,
	},
	{
		id: "org-unset",
		slug: "quota-unset",
		name: "Quota unset",
		visitorTurnsPerHour: null,
		originTurnsPerHour: null,
	},
];

describe("organizations.listWidgetQuotaStatus", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getOrganizationById.mockImplementation(async (_db, id) =>
			id === ORGANIZATION_ID ? { id } : null,
		);
		mocks.listOrganizationWidgetQuotaStatus.mockResolvedValue(ROWS);
	});

	it("returns quota rows to a platform-admin user", async () => {
		const client = createRouterClient(organizationsContractRouter, {
			context: userContext({ roles: ["platform-admin"] }),
		});
		await expect(client.listWidgetQuotaStatus({})).resolves.toEqual({
			organizations: ROWS,
		});
	});

	it("admits a background tedi run holding platform:admin", async () => {
		const client = createRouterClient(organizationsContractRouter, {
			context: tediContext(["platform:admin"]),
		});
		await expect(client.listWidgetQuotaStatus({})).resolves.toEqual({
			organizations: ROWS,
		});
	});

	it("refuses a tenant admin and a tedi without platform authority", async () => {
		for (const context of [
			userContext({ roles: ["org-admin"] }),
			tediContext([]),
		]) {
			const client = createRouterClient(organizationsContractRouter, {
				context,
			});
			await expect(client.listWidgetQuotaStatus({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		expect(mocks.listOrganizationWidgetQuotaStatus).not.toHaveBeenCalled();
	});
});
