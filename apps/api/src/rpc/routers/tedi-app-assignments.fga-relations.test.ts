import { createRouterClient } from "@orpc/server";
import type { FgaRelationRow } from "@tedix/auth/fga-relation-queries";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getManagementClient: vi.fn(() => ({}) as never),
	queryAppRelations: vi.fn(),
	queryTediRelations: vi.fn(),
	getAppById: vi.fn(),
	getTediById: vi.fn(),
	getAppsByOrganization: vi.fn(),
	getTedisByOrganization: vi.fn(),
}));

vi.mock("@tedix/auth/client", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getManagementClient: mocks.getManagementClient };
});

vi.mock("@tedix/auth/fga-relation-queries", () => ({
	queryAppRelations: mocks.queryAppRelations,
	queryTediRelations: mocks.queryTediRelations,
}));

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppById: mocks.getAppById };
});

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getAppsByOrganization: mocks.getAppsByOrganization };
});

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getTediById: mocks.getTediById };
});

vi.mock("@tedix/db/queries/tedi-roster", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getTedisByOrganization: mocks.getTedisByOrganization };
});

import {
	listFgaRelationsByApp,
	listFgaRelationsByTedi,
} from "./assignment-reads";

const ORG_ID = "3f4d1c7a-8b2e-4f61-9a0d-5c6e7f8a9b01";
const FOREIGN_ORG_ID = "8a7b6c5d-4e3f-4a2b-9c8d-7e6f5a4b3c2d";
const OTHER_ORG_APP_ID = "5d2c9f10-7e3a-4b88-9c11-2e4f6a8b0c33";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const TEDI_ID = "9c1de3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f";

function context(): BaseContext {
	return {
		apiKey: {
			id: "key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["tedis:read"],
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P-test",
			DESCOPE_MANAGEMENT_KEY: "K-test",
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/tedi-app-assignments"),
	} as BaseContext;
}

function client() {
	return createRouterClient(
		{ listFgaRelationsByApp, listFgaRelationsByTedi },
		{ context: context() },
	);
}

const ACTIVE_TEDI = {
	id: TEDI_ID,
	name: "Active Tedi",
	slug: "active-tedi",
	organizationId: ORG_ID,
	descopeUserId: "descope-active",
	retiredAt: null,
};

const RETIRED_TEDI = {
	id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
	name: "Retired Tedi",
	slug: "retired-tedi",
	organizationId: ORG_ID,
	descopeUserId: "descope-retired",
	retiredAt: "2026-01-01T00:00:00.000Z",
};

const ORG_APP = {
	id: APP_ID,
	name: "Test App",
	slug: "test-app",
	organizationId: ORG_ID,
};

function appRelation(
	resource: string,
	relationDefinition: string,
	target: string,
): FgaRelationRow {
	return { resource, namespace: "app", relationDefinition, target };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getAppById.mockResolvedValue(ORG_APP);
	mocks.getAppsByOrganization.mockResolvedValue([ORG_APP]);
	mocks.getTediById.mockResolvedValue(ACTIVE_TEDI);
	mocks.getTedisByOrganization.mockImplementation(
		async (_db, organizationId, options) => {
			if (organizationId !== ORG_ID) return [];
			return options?.includeRetired
				? [ACTIVE_TEDI, RETIRED_TEDI]
				: [ACTIVE_TEDI];
		},
	);
	mocks.queryAppRelations.mockResolvedValue([]);
	mocks.queryTediRelations.mockResolvedValue([]);
});

describe("listFgaRelationsByApp", () => {
	it("reports unknown targets, retired tedis, and unmodeled relations together", async () => {
		mocks.queryAppRelations.mockResolvedValue([
			appRelation(APP_ID, "operator", "descope-stranger"),
			appRelation(APP_ID, "operator", RETIRED_TEDI.descopeUserId),
			appRelation(APP_ID, "auditor", ACTIVE_TEDI.descopeUserId),
		]);

		const result = await client().listFgaRelationsByApp({ appId: APP_ID });

		expect(result).toMatchObject({
			unresolvedTargetCount: 1,
			relations: [
				{
					target: "descope-stranger",
					tediId: null,
					tediSlug: null,
					tediRetired: null,
				},
				{ tediId: RETIRED_TEDI.id, tediRetired: true },
				{ relation: "auditor", tediId: TEDI_ID },
			],
		});
	});

	it("propagates a failed query instead of reporting no relations", async () => {
		mocks.queryAppRelations.mockRejectedValue(
			new Error("FGA resourceRelations query failed: rate limited"),
		);

		await expect(
			client().listFgaRelationsByApp({ appId: APP_ID }),
		).rejects.toThrow(/rate limited/);
	});

	it("refuses an app outside the caller's organization before querying Descope", async () => {
		mocks.getAppById.mockResolvedValue({
			...ORG_APP,
			organizationId: FOREIGN_ORG_ID,
		});

		await expect(
			client().listFgaRelationsByApp({ appId: APP_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.queryAppRelations).not.toHaveBeenCalled();
	});
});

describe("listFgaRelationsByTedi", () => {
	it("counts a relation on a resource the organization does not own without naming it", async () => {
		mocks.queryTediRelations.mockResolvedValue([
			appRelation(APP_ID, "observer", ACTIVE_TEDI.descopeUserId),
			appRelation(OTHER_ORG_APP_ID, "operator", ACTIVE_TEDI.descopeUserId),
		]);

		const result = await client().listFgaRelationsByTedi({ tediId: TEDI_ID });

		expect(result.relations).toEqual([
			{
				namespace: "app",
				relation: "observer",
				appId: APP_ID,
				appSlug: "test-app",
			},
		]);
		expect(result.unresolvedRelationCount).toBe(1);
		// The foreign resource ID belongs to another tenant and must not appear
		// anywhere in an org-scoped response.
		expect(JSON.stringify(result)).not.toContain(OTHER_ORG_APP_ID);
	});

	it("fails loudly for a tedi with no Descope identity rather than reporting no relations", async () => {
		mocks.getTediById.mockResolvedValue({
			...ACTIVE_TEDI,
			descopeUserId: null,
		});

		await expect(
			client().listFgaRelationsByTedi({ tediId: TEDI_ID }),
		).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
	});

	it("propagates a failed query instead of reporting no relations", async () => {
		mocks.queryTediRelations.mockRejectedValue(
			new Error("FGA targetsRelations query failed: rate limited"),
		);

		await expect(
			client().listFgaRelationsByTedi({ tediId: TEDI_ID }),
		).rejects.toThrow(/rate limited/);
	});

	it("refuses a tedi outside the caller's organization before querying Descope", async () => {
		mocks.getTediById.mockResolvedValue({
			...ACTIVE_TEDI,
			organizationId: FOREIGN_ORG_ID,
		});

		await expect(
			client().listFgaRelationsByTedi({ tediId: TEDI_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.queryTediRelations).not.toHaveBeenCalled();
	});
});
