import { DatabaseSync } from "node:sqlite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tenantStoreMigrations } from "../../../../packages/db/src/tenant-store/migrations";
import { executeMemoryQuery } from "@tedix/db/queries/memory-graph/tenant-rpc";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";
import { readOwnedMemory } from "./memory-owner-read";

const mocks = vi.hoisted(() => ({ workspace: vi.fn(), visible: vi.fn() }));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: mocks.workspace,
}));
vi.mock("./os-workspace-visibility", () => ({
	assertOsWorkspaceVisible: mocks.visible,
}));

const organizationId = "fictional-orchard";
const owner = { kind: "organization", organizationId } as const;
const recent = { operation: "temporalRecall", input: { query: "recent" } };
const context = (overrides: Partial<BaseContext> = {}): BaseContext =>
	({
		authType: "tedi",
		organizationId,
		tediId: "a",
		tediScopes: ["mcp:memory.read"],
		headers: new Headers(),
		env: {},
		...overrides,
	}) as BaseContext;
const runtime = { ownedMemory: vi.fn() };
const config = { plane: "runtime", runtime } as const;
const user = {
	sub: "member",
	permissions: ["tedis:read"],
	roles: [],
} as NonNullable<BaseContext["user"]>;

beforeEach(() => {
	runtime.ownedMemory.mockReset().mockResolvedValue([]);
	mocks.workspace.mockReset();
	mocks.visible.mockReset().mockResolvedValue(undefined);
});

describe("verified memory reader routing", () => {
	it("binds the verified tedi over a requested tediId", async () => {
		await readOwnedMemory(context(), config, owner, {
			operation: "hydrateRecall",
			input: { factIds: ["private-a"], tediId: "b" },
		});
		expect(runtime.ownedMemory).toHaveBeenCalledWith(
			owner,
			{ organizationId, principalId: "tedi:a", workspaceIds: [] },
			{
				operation: "hydrateRecall",
				input: { factIds: ["private-a"], tediId: "a" },
			},
		);
	});
	it("keeps M2M org reads but requires a canonical identity for scoped memory", async () => {
		const serviceAccount = { clientId: "client-a", scope: "mcp:memory.read" };
		const caller = context({ authType: "m2m", serviceAccount });
		await readOwnedMemory(caller, config, owner, {
			operation: "temporalRecall",
			input: { query: "recent", tediId: "b" },
		});
		expect(runtime.ownedMemory).toHaveBeenCalledWith(
			owner,
			expect.objectContaining({ principalId: "m2m:client-a" }),
			{
				operation: "temporalRecall",
				input: { query: "recent", tediId: undefined },
			},
		);
		await expect(
			readOwnedMemory(
				caller,
				config,
				{ kind: "personal", organizationId, principalId: "m2m:client-a" },
				recent,
			),
		).rejects.toThrow("canonical service principal");
		await readOwnedMemory(
			context({
				...caller,
				serviceAccount: { ...serviceAccount, canonicalPrincipalId: "svc" },
			}),
			config,
			{ kind: "personal", organizationId, principalId: "service:svc" },
			recent,
		);
		expect(runtime.ownedMemory).toHaveBeenCalledTimes(2);
	});
	it.each([
		[
			"forwarded identity headers without a tedi",
			{
				tediId: undefined,
				headers: new Headers({
					"X-Tedix-Tedi-Id": "a",
					"X-Tedix-Acting-User": "owner",
				}),
			},
			"identity",
		],
		[
			"acting-user service binding",
			{
				authType: "service-binding",
				tediId: undefined,
				descopeUserId: "owner",
				gatewayEndUserId: "owner",
			},
			"identity",
		],
		[
			"external agent without a session",
			{
				authType: "service-binding",
				externalAgentPrincipalId: "agent",
				externalAgentSessionId: undefined,
			},
			"identity",
		],
		[
			"foreign API key",
			{
				authType: "apikey",
				apiKey: {
					id: "key",
					organizationId: "foreign",
					name: "test",
					scopes: ["mcp:memory.read"],
				},
			},
			"identity",
		],
		["missing read scope", { tediScopes: ["mcp:memory.write"] }, "permission"],
		[
			"narrower OIDC scopes",
			{ authType: "user", user, oidcScopes: [] },
			"permission",
		],
		[
			"user without RBAC",
			{ authType: "user", user: { ...user, permissions: [] } },
			"permission",
		],
	] satisfies [string, Partial<BaseContext>, string][])(
		"rejects %s before storage",
		async (_name, overrides, message) => {
			await expect(
				readOwnedMemory(context(overrides), config, owner, recent),
			).rejects.toThrow(message);
			expect(runtime.ownedMemory).not.toHaveBeenCalled();
		},
	);
	it("rejects a write operation through the read port before storage", async () => {
		await expect(
			readOwnedMemory(context(), config, owner, {
				operation: "createFact",
				input: {},
			} as never),
		).rejects.toThrow("Unsupported memory read operation");
		expect(runtime.ownedMemory).not.toHaveBeenCalled();
	});
	it("denies foreign owners before reading workspace state", async () => {
		await expect(
			readOwnedMemory(
				context(),
				config,
				{ kind: "workspace", organizationId: "foreign", workspaceId: "ws" },
				recent,
			),
		).rejects.toThrow("authenticated organization");
		expect(mocks.workspace).not.toHaveBeenCalled();
		expect(runtime.ownedMemory).not.toHaveBeenCalled();
	});
	it("checks live workspace visibility on every call and honors revocation", async () => {
		const scoped = { kind: "workspace", organizationId, workspaceId: "ws" };
		mocks.workspace.mockResolvedValue({
			id: "ws",
			organizationId,
			status: "active",
		});
		await readOwnedMemory(context(), config, scoped, recent);
		expect(runtime.ownedMemory).toHaveBeenCalledWith(
			scoped,
			expect.objectContaining({ workspaceIds: ["ws"] }),
			expect.anything(),
		);
		mocks.visible.mockRejectedValue(new Error("access revoked"));
		await expect(
			readOwnedMemory(context(), config, scoped, recent),
		).rejects.toThrow("access revoked");
		expect(runtime.ownedMemory).toHaveBeenCalledTimes(1);
	});
	it("binds personal ownership to the verified principal and never falls back to org D1", async () => {
		const personal = (principalId: string) =>
			({ kind: "personal", organizationId, principalId }) as const;
		await readOwnedMemory(context(), config, personal("tedi:a"), recent);
		await expect(
			readOwnedMemory(context(), config, personal("tedi:b"), recent),
		).rejects.toThrow("another principal");
		await expect(
			readOwnedMemory(
				context(),
				{ plane: "platform-d1", db: {} as BaseContext["db"] },
				personal("tedi:a"),
				recent,
			),
		).rejects.toThrow("owner-partitioned");
		expect(runtime.ownedMemory).toHaveBeenCalledTimes(1);
	});
});

describe("gateway policy parity on the core source and tenant SQLite", () => {
	// [id, organization, tedi, visibility, review status, use policy]
	const facts = [
		["public", organizationId, null, "org", "confirmed", "can_use_as_evidence"],
		[
			"private-a",
			organizationId,
			"a",
			"private",
			"confirmed",
			"requires_user_confirmation",
		],
		[
			"private-b",
			organizationId,
			"b",
			"private",
			"confirmed",
			"can_use_as_evidence",
		],
		[
			"restricted",
			organizationId,
			"a",
			"org",
			"restricted",
			"can_use_as_evidence",
		],
		[
			"blocked",
			organizationId,
			"a",
			"org",
			"confirmed",
			"do_not_inject_automatically",
		],
		["foreign", "other", "a", "org", "confirmed", "can_use_as_evidence"],
	] as const;
	const insertFact = (marks: string) =>
		`INSERT INTO memory_facts(id,organization_id,tedi_id,visibility,review_status,use_policy,content,fact_type,confidence,valid_from,created_at,updated_at) VALUES (${marks},'Cobalt PO-4471 inventory on November 3','technical',0.9,'2026-11-03T09:00:00Z','2026-08-03T09:00:00Z','2026-11-03T09:00:00Z')`;
	/** The core store the gateway reads on the platform plane. */
	async function postgresSource() {
		const { db, engine } = await migratedCoreFixture();
		await seedCoreOrganizations(db, organizationId, "other");
		for (const id of ["a", "b"]) await seedCoreTedi(db, organizationId, id);
		for (const fact of facts)
			await engine.query(insertFact("$1,$2,$3,$4,$5,$6"), [...fact]);
		return db;
	}
	// The D1 source and the tenant store run the same SQLite recall SQL, so their rows match exactly.
	let source: DatabaseSync;
	let tenant: DatabaseSync;
	beforeAll(() => {
		source = createMigratedSqlite();
		for (const id of [organizationId, "other"])
			source
				.prepare("INSERT INTO organizations(id,name,slug) VALUES (?,?,?)")
				.run(id, id, id);
		for (const id of ["a", "b"])
			source
				.prepare(
					"INSERT INTO tedis(id,organization_id,name,slug) VALUES (?,?,?,?)",
				)
				.run(id, organizationId, id, id);
		tenant = new DatabaseSync(":memory:");
		for (const migration of Object.values(tenantStoreMigrations))
			tenant.exec(migration);
		tenant
			.prepare(
				"INSERT INTO memory_store_identity VALUES (1,?,'organization',?,'2026-11-08')",
			)
			.run(organizationId, organizationId);
		// The tenant store rejects foreign rows (tenant-schema.test.ts), so only the source holds one.
		for (const db of [source, tenant])
			for (const fact of facts)
				if (db === source || fact[1] === organizationId)
					db.prepare(insertFact("?,?,?,?,?,?")).run(...fact);
	});
	afterAll(() => tenant?.close());
	it.each(
		(["postgres", "d1"] as const).flatMap((store) =>
			(["a", "b", undefined] as const).map(
				(tediId) => [tediId, store] as const,
			),
		),
	)(
		"preserves principal %s visibility and policies through hydration and recall from the %s source",
		async (tediId, store) => {
			const sourceDb =
				store === "postgres"
					? await postgresSource()
					: createDbClient(createD1Facade(source));
			const tenantDb = createDbClient(createD1Facade(tenant));
			const caller = tediId
				? context({ tediId, db: sourceDb })
				: context({
						authType: "apikey",
						tediId: undefined,
						db: sourceDb,
						apiKey: {
							id: "reader",
							name: "test",
							organizationId,
							scopes: ["mcp:memory.read"],
						},
					});
			runtime.ownedMemory.mockImplementation((_owner, _access, bound) =>
				executeMemoryQuery(
					{ db: tenantDb, auditDb: tenantDb.$client },
					{ organizationId },
					bound,
				),
			);
			const expected = [
				"public",
				...(tediId ? [`private-${tediId}`] : []),
			].sort();
			const now = "2026-11-08T12:00:00Z";
			for (const request of [
				{
					operation: "hydrateRecall",
					input: { factIds: facts.map(([id]) => id), tediId: "forged", now },
				},
				{
					operation: "lexicalRecall",
					input: { query: "PO-4471", tediId: "forged", now },
				},
				{
					operation: "temporalRecall",
					input: { query: "November 3", tediId: "forged", now },
				},
			] as const) {
				const before = await readOwnedMemory(
					caller,
					{ plane: "platform-d1", db: sourceDb },
					owner,
					request,
				);
				const after = await readOwnedMemory(caller, config, owner, request);
				const visible = (rows: typeof after) =>
					[
						...new Set(
							rows.map((row) => ("factId" in row ? row.factId : row.id)),
						),
					].sort();
				expect(visible(before)).toEqual(expected);
				expect(visible(after)).toEqual(expected);
				// Lexical rank and tie order are each engine's own (ts_rank, bm25).
				if (store === "d1" || request.operation !== "lexicalRecall")
					expect(after).toEqual(before);
			}
		},
	);
});
