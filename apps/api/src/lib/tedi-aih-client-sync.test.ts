import { beforeEach, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	loadByUserId: vi.fn(),
	search: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
	create: vi.fn(),
	store: vi.fn(),
}));

vi.mock("@tedix/auth/aih-client", () => ({
	searchDescopeMcpServerClients: mocks.search,
	updateDescopeMcpServerClient: mocks.update,
	deleteDescopeMcpServerClient: mocks.remove,
	createDescopeMcpServerClient: mocks.create,
	getDescopeMcpServerClientSecret: async () => "secret-1",
}));

vi.mock("@tedix/auth/aih-mcp-server", () => ({
	loadDescopeMcpServer: async () => ({
		id: "MS-1",
		approvedScopes: {
			connectionsScopes: [
				{ name: "mcp:apps.read" },
				{ name: "mcp:apps.write" },
			],
		},
	}),
}));

vi.mock("./tedi-aih-secrets", () => ({
	storeAihCredentials: mocks.store,
	checkAihCredentialSecrets: vi.fn(),
	deleteAihCredentialSecrets: vi.fn(),
}));

vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: { user: { loadByUserId: mocks.loadByUserId } },
	}),
}));

import {
	attestTediDescopeSubject,
	ensureTediAihClientForApp,
} from "./tedi-aih-client-sync";

beforeEach(() => {
	vi.clearAllMocks();
});

it("fails closed when the live Descope subject does not match the tedi", async () => {
	mocks.loadByUserId.mockResolvedValue({
		ok: true,
		data: {
			userId: "U-reviewer",
			loginIds: ["someone-else"],
			customAttributes: { tediId: "different", entityType: "human" },
		},
	});

	const result = await attestTediDescopeSubject(
		{
			DESCOPE_PROJECT_ID: "P-test",
			DESCOPE_MANAGEMENT_KEY: "K-test",
		},
		{
			id: "5eed0039-0000-4000-8000-000000000039",
			name: "Code Reviewer",
			slug: "code-reviewer",
			descopeUserId: "U-reviewer",
		},
	);

	expect(result).toMatchObject({
		verified: false,
		loginIdPresent: false,
		entityTypeMatches: false,
		tediIdMatches: false,
	});
});

/** Syncs a tedi whose stored client has `held`, for a gateway that lists `wanted`. */
function syncClient(held: string[], wanted: string[]) {
	const client = {
		id: "C-1",
		clientId: "client-1",
		name: "tedi:helper:t-1",
		scopes: held,
	};
	mocks.search.mockImplementation(async () => [{ ...client }]);
	mocks.create.mockResolvedValue({
		id: "C-2",
		clientId: "client-2",
		clientSecret: "secret-2",
	});
	const run = () =>
		ensureTediAihClientForApp({
			env: {} as never,
			db: {} as never,
			masterKey: "key",
			tedi: { id: "t-1", name: "Helper", slug: "helper" },
			app: {
				id: "app-1",
				slug: "acme-unified",
				metadata: {
					mcpConfig: {
						descopeResourceId: "MS-1",
						toolScopes: { apps: wanted },
					},
				},
			} as never,
			role: "operator",
		});
	return { client, run };
}
const READ = "mcp:apps.read";
const WRITE = "mcp:apps.write";

it("adds a permission to the same client, also when the update answers with an error after applying", async () => {
	const { client, run } = syncClient([WRITE], [READ, WRITE]);
	mocks.update.mockImplementation(async (_env, { scopes }) => {
		client.scopes = scopes;
		throw new Error("500");
	});

	await expect(run()).resolves.toMatchObject({
		status: "updated",
		clientId: "client-1",
	});
	expect(mocks.update).toHaveBeenCalledOnce();
	expect(mocks.remove).not.toHaveBeenCalled();
	expect(mocks.store.mock.calls[0]?.[0]).toMatchObject({
		clientId: "client-1",
		clientSecret: "secret-1",
	});
});

it("stops, and keeps the client, when an added permission does not show up", async () => {
	const { run } = syncClient([WRITE], [READ, WRITE]);

	await expect(run()).rejects.toThrow("was not replaced");
	expect(mocks.remove).not.toHaveBeenCalled();
	expect(mocks.create).not.toHaveBeenCalled();
	expect(mocks.store).not.toHaveBeenCalled();
});

it("still replaces the client to remove a permission", async () => {
	const { run } = syncClient([READ, WRITE], [WRITE]);

	await expect(run()).resolves.toMatchObject({ clientId: "client-2" });
	expect(mocks.update).not.toHaveBeenCalled();
	expect(mocks.remove).toHaveBeenCalledOnce();
});
