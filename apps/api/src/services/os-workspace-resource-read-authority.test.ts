import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import {
	authorizeWorkspaceResourceRead,
	resolveWorkspacePersonalReadCredential,
} from "./os-workspace-resource-read-authority";

const mocks = vi.hoisted(() => ({
	workspace: vi.fn(),
	resource: vi.fn(),
	tedi: vi.fn(),
	apps: vi.fn(),
	roles: vi.fn(),
	workspaceRole: vi.fn(),
	skillRun: vi.fn(),
	delegation: vi.fn(),
}));
vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: mocks.skillRun,
}));
vi.mock("./personal-resource-delegation-run", () => ({
	authorizePersonalResourceDelegation: mocks.delegation,
	resolvePersonalResourceDelegatedCredential: mocks.delegation,
}));
vi.mock("@tedix/db/queries/os-workspace-access/roles", () => ({
	readWorkspaceRuntimeRole: mocks.workspaceRole,
}));
vi.mock("@tedix/db/query-client", () => ({
	createDbQueryClient: () => ({}),
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: mocks.workspace,
}));
vi.mock("@tedix/db/queries/os-workspaces/resources", () => ({
	getOsWorkspaceResource: mocks.resource,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/apps", () => ({
	listAppReferenceMetadataByOrganization: mocks.apps,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({}),
}));
vi.mock("@tedix/auth/fga", () => ({
	getAssignedAppRoles: mocks.roles,
}));

const workspaceId = "11111111-1111-4111-8111-111111111111";
const resourceId = "22222222-2222-4222-8222-222222222222";
const toolId = "osWorkspaces.resources.readFile";
const requiredScopes = ["https://www.googleapis.com/auth/drive.readonly"];
const workspace = {
	id: workspaceId,
	organizationId: "org-1",
	status: "active",
};
const input = {
	workspaceId,
	resourceId,
	expectedProviderId: "google-drive",
	expectedResourceType: "file",
};
const resource = {
	id: resourceId,
	organizationId: workspace.organizationId,
	workspaceId,
	providerId: "google-drive",
	resourceType: "file",
	providerResourceId: "drive-file-123",
	connectionScope: "tenant",
	requiredScopes: JSON.stringify(requiredScopes),
	status: "active",
};
const personalResource = {
	...resource,
	connectionScope: "user",
	connectionInstanceId: "33333333-3333-4333-8333-333333333333",
	personalOwnerUserId: "owner-1",
} as Parameters<typeof resolveWorkspacePersonalReadCredential>[1];
const tedi = {
	id: "tedi-1",
	descopeUserId: "descope-tedi-1",
	ownerUserId: "owner-1",
	status: "active",
	scope: "personal",
	retiredAt: null,
};
const driveApp = {
	id: "drive-app",
	slug: "google-drive-installation",
	metadata: { mcpConfig: { connectionProviderId: "google-drive" } },
};
const humanContext = {
	authType: "user",
	organizationId: workspace.organizationId,
	user: { sub: "user-1" },
	env: { DB: {} },
	db: {},
} as unknown as BaseContext;
const tediContext = {
	...humanContext,
	authType: "service-binding",
	user: undefined,
	tediId: tedi.id,
	tediScopes: ["connections.execute"],
	headers: new Headers({ "X-Tedix-Mcp-Tool-Id": toolId }),
	// An owner's identity forwarded for provenance cannot authorize personal reads.
	descopeUserId: tedi.ownerUserId,
} as BaseContext;
const readAsTedi = () => authorizeWorkspaceResourceRead(tediContext, input);

describe("Workspace resource read authority", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.workspace.mockResolvedValue(workspace);
		mocks.resource.mockImplementation(async (_db, lookup) =>
			lookup.organizationId === resource.organizationId &&
			lookup.workspaceId === resource.workspaceId &&
			lookup.resourceId === resource.id
				? resource
				: null,
		);
		mocks.tedi.mockResolvedValue(tedi);
		mocks.workspaceRole.mockImplementation(async (_db, _lookup, actor) =>
			actor.actorKind === "tedi" && actor.actorId === tedi.id ? "build" : null,
		);
		mocks.apps.mockImplementation(async (_db, organizationId) =>
			organizationId === workspace.organizationId ? [driveApp] : [],
		);
		mocks.roles.mockImplementation(async (_client, subject, appIds: string[]) =>
			subject === tedi.descopeUserId && appIds.includes(driveApp.id)
				? { [driveApp.id]: "observer" }
				: {},
		);
	});

	it.each([
		["interactive user", humanContext],
		["authorized Tedi", tediContext],
	])(
		"returns the exact resource and its persisted scopes for an %s",
		async (_label, context) => {
			await expect(
				authorizeWorkspaceResourceRead(context, input),
			).resolves.toEqual({ resource, requiredScopes });
		},
	);

	it("refuses a Tedi with provider access but no Workspace builder grant", async () => {
		mocks.workspaceRole.mockResolvedValue(null);
		await expect(readAsTedi()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.resource).not.toHaveBeenCalled();
	});

	it.each([
		["a removed reference", { ...resource, status: "removed" }],
		["a different provider", { ...resource, providerId: "other-provider" }],
		["a different object type", { ...resource, resourceType: "folder" }],
	])("denies %s", async (_label, row) => {
		mocks.resource.mockResolvedValue(row);
		await expect(readAsTedi()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("does not read a resource attached to another Workspace", async () => {
		const otherWorkspace = { ...workspace, id: "other-workspace" };
		mocks.workspace.mockResolvedValue(otherWorkspace);
		await expect(
			authorizeWorkspaceResourceRead(tediContext, {
				...input,
				workspaceId: otherWorkspace.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it.each([
		["archived", { ...workspace, status: "archived" }],
		["cross-tenant", { ...workspace, organizationId: "org-2" }],
	])(
		"refuses a %s Workspace before reading its resources",
		async (_label, row) => {
			mocks.workspace.mockResolvedValue(row);
			await expect(readAsTedi()).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(mocks.resource).not.toHaveBeenCalled();
		},
	);

	it("fails closed on a malformed persisted scope", async () => {
		mocks.resource.mockResolvedValue({ ...resource, requiredScopes: '[""]' });
		await expect(readAsTedi()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses a Tedi assigned only to an unrelated app", async () => {
		mocks.roles.mockResolvedValue({ "other-app": "observer" });
		await expect(readAsTedi()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses a retired Tedi even with a provider assignment", async () => {
		mocks.tedi.mockResolvedValue({
			...tedi,
			retiredAt: "2026-09-25T00:00:00Z",
		});
		await expect(readAsTedi()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("does not infer provider authority from the assigned app's slug", async () => {
		mocks.apps.mockResolvedValue([
			{
				...driveApp,
				slug: "google-drive",
				metadata: { mcpConfig: { connectionProviderId: "other" } },
			},
		]);
		await expect(readAsTedi()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it.each([
		["connected-app scope", { ...tediContext, tediScopes: [] }],
		["verified tool", { ...tediContext, headers: new Headers() }],
		["acting reader", { ...tediContext, tediId: undefined }],
	])("refuses a service binding missing the %s", async (_label, context) => {
		await expect(
			authorizeWorkspaceResourceRead(context, input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("never lets a background Tedi inherit a personal connection", async () => {
		mocks.resource.mockResolvedValue(personalResource);
		await expect(readAsTedi()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it.each([
		["only writes", { operations: ["write"] }],
		["no delegation", { delegationId: undefined }],
		[
			"another account",
			{ connectionInstanceId: "55555555-5555-4555-8555-555555555555" },
		],
	])(
		"refuses a personal credential when the run admits %s",
		async (_label, override) => {
			const runContext = {
				...tediContext,
				env: { ...tediContext.env, ENVIRONMENT: "test" },
				headers: new Headers({
					"X-Tedix-Mcp-Tool-Id": toolId,
					"X-Tedix-Skill-Run-Id": "run-1",
				}),
			} as BaseContext;
			const source = {
				workspaceResourceId: resourceId,
				workspaceId,
				providerId: personalResource.providerId,
				resourceType: personalResource.resourceType,
				providerResourceId: personalResource.providerResourceId,
				connectionScope: personalResource.connectionScope,
				personalOwnerUserId: personalResource.personalOwnerUserId,
				connectionInstanceId: personalResource.connectionInstanceId,
				delegationId: "44444444-4444-4444-8444-444444444444",
				toolIds: [toolId],
				requiredScopes,
				operations: ["read"],
				...override,
			};
			mocks.skillRun.mockResolvedValue({
				skillId: "skill-1",
				skillRevision: 1,
				resourceAccessEnvelope: { version: 1, sources: [source] },
			});
			await expect(
				resolveWorkspacePersonalReadCredential(
					runContext,
					personalResource,
					requiredScopes,
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.delegation).not.toHaveBeenCalled();
		},
	);
});
