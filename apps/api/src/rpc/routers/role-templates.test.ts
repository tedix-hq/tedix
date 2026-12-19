import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	byKey: vi.fn(),
	copy: vi.fn(),
	byId: vi.fn(),
	update: vi.fn(),
	archive: vi.fn(),
	restore: vi.fn(),
}));
vi.mock("@tedix/db/queries/role-templates/crud", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/role-templates/crud")
	>()),
	getRoleTemplateByKey: mocks.byKey,
	copyPlatformRoleTemplate: mocks.copy,
	getRoleTemplateByIdForOrganization: mocks.byId,
	updateRoleTemplate: mocks.update,
	archiveRoleTemplate: mocks.archive,
	restoreRoleTemplate: mocks.restore,
}));
import { roleTemplatesContractRouter } from "./role-templates";

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG = "00000000-0000-4000-8000-000000000002";
const SOURCE = "00000000-0000-4000-8000-000000000003";

function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		organizationId: ORG,
		userRole: "owner",
		user: { sub: "owner", roles: ["owner"], permissions: ["settings:manage"] },
		db: {} as BaseContext["db"],
		env: {} as CloudflareEnv,
		headers: new Headers(),
		url: new URL("https://api.example.test/rpc/role-templates"),
		...overrides,
	} as BaseContext;
}

it("returns CONFLICT when the organization already has the role template key", async () => {
	mocks.byKey.mockResolvedValueOnce({ id: SOURCE, orgId: ORG, key: "cmo" });
	const client = createRouterClient(roleTemplatesContractRouter, {
		context: () => context(),
	});

	await expect(
		client.create({ key: "cmo", name: "CMO", persona: "SOUL" }),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

describe("copy platform role template authorization", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.copy.mockResolvedValue({ id: "copy" });
	});

	it("copies only into the verified owner organization", async () => {
		const client = createRouterClient(roleTemplatesContractRouter, {
			context: () => context(),
		});
		await client.copyPlatform({
			sourceTemplateId: SOURCE,
			organizationId: ORG,
		});
		expect(mocks.copy).toHaveBeenCalledWith(expect.anything(), {
			sourceId: SOURCE,
			orgId: ORG,
		});
	});

	it("rejects a different or missing organization", async () => {
		const client = createRouterClient(roleTemplatesContractRouter, {
			context: () => context(),
		});
		await expect(
			client.copyPlatform({
				sourceTemplateId: SOURCE,
				organizationId: OTHER_ORG,
			}),
		).rejects.toThrow();
		const unscoped = createRouterClient(roleTemplatesContractRouter, {
			context: () => context({ organizationId: undefined }),
		});
		await expect(
			unscoped.copyPlatform({
				sourceTemplateId: SOURCE,
				organizationId: OTHER_ORG,
			}),
		).rejects.toThrow();
		expect(mocks.copy).not.toHaveBeenCalled();
	});

	it("rejects non-owner and machine callers even with a governance grant", async () => {
		for (const overrides of [
			{ userRole: "member" } as Partial<BaseContext>,
			{
				authType: "apikey",
				apiKey: { scopes: ["earned-delegation:govern"] },
			} as Partial<BaseContext>,
		]) {
			const client = createRouterClient(roleTemplatesContractRouter, {
				context: () => context(overrides),
			});
			await expect(
				client.copyPlatform({ sourceTemplateId: SOURCE }),
			).rejects.toThrow();
		}
		expect(mocks.copy).not.toHaveBeenCalled();
	});
});

describe("update, archive and restore role template authorization", () => {
	const TEMPLATE = "00000000-0000-4000-8000-000000000004";
	const ownedRow = {
		id: TEMPLATE,
		orgId: ORG,
		key: "cmo",
		name: "CMO",
		description: null,
		persona: "SOUL",
		standingObjectives: [],
		tags: [],
		capabilityProfile: "standard",
		cronTemplateNames: [],
		metadata: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: null,
		archivedAt: null,
	};

	beforeEach(() => {
		vi.resetAllMocks();
		mocks.byId.mockResolvedValue(ownedRow);
		mocks.update.mockResolvedValue(ownedRow);
		mocks.archive.mockResolvedValue(ownedRow);
		mocks.restore.mockResolvedValue(ownedRow);
	});

	function client(overrides: Partial<BaseContext> = {}) {
		return createRouterClient(roleTemplatesContractRouter, {
			context: () => context(overrides),
		});
	}

	it("lets an owner edit, archive and restore their org's template", async () => {
		const c = client();
		await c.update({ id: TEMPLATE, name: "New", tags: ["x"] });
		expect(mocks.update).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: TEMPLATE, orgId: ORG, name: "New" }),
		);
		await c.archive({ id: TEMPLATE });
		expect(mocks.archive).toHaveBeenCalledWith(
			expect.anything(),
			TEMPLATE,
			expect.any(String),
			ORG,
		);
		await c.restore({ id: TEMPLATE });
		expect(mocks.restore).toHaveBeenCalledWith(expect.anything(), {
			id: TEMPLATE,
			orgId: ORG,
		});
	});

	it("refuses platform templates, other orgs' templates and callers without authority", async () => {
		const c = client();
		mocks.byId.mockResolvedValue({ ...ownedRow, orgId: null });
		await expect(c.update({ id: TEMPLATE, name: "x" })).rejects.toThrow();
		await expect(c.archive({ id: TEMPLATE })).rejects.toThrow();
		mocks.byId.mockResolvedValue(undefined);
		await expect(c.restore({ id: TEMPLATE })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.byId).toHaveBeenLastCalledWith(
			expect.anything(),
			TEMPLATE,
			ORG,
		);
		mocks.byId.mockResolvedValue(ownedRow);
		await expect(
			client({ userRole: "member" }).archive({ id: TEMPLATE }),
		).rejects.toThrow();
		expect(mocks.update).not.toHaveBeenCalled();
		expect(mocks.archive).not.toHaveBeenCalled();
		expect(mocks.restore).not.toHaveBeenCalled();
	});
});
