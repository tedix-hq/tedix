import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import { DatabaseSync } from "node:sqlite";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { createDbClient, createDbSession } from "../client";
import { policyPacks } from "../schema/control-plane";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import { withD1Ledger } from "../d1-ledger";
import { getActiveSystemPolicy } from "./control-plane/system-policy";
import { getInstallationTrustPolicy } from "./installation-trust";

const databases: DatabaseSync[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const sqlite of databases.splice(0)) sqlite.close();
});

const policy = {
	version: 1,
	aggregate: {
		sharedSourceOrganizationIds: ["org-publisher"],
		aggregateHostOrganizationIds: ["org-host"],
	},
};

function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(schemaDdl(policyPacks));
	const db = createDbClient(createD1Facade(sqlite));
	const insert = (overrides: Record<string, unknown> = {}) =>
		insertPolicy(db, overrides);
	return { db, insert, sqlite };
}

function insertPolicy(
	db: ReturnType<typeof createDbClient>,
	overrides: Record<string, unknown>,
) {
	return db.insert(coreTable(db, policyPacks)).values({
		id: "trust-1",
		name: "Installation trust",
		slug: "installation-trust",
		scope: "system",
		organizationId: null,
		target: "shared",
		status: "active",
		version: 1,
		publishedAt: "2026-01-01T00:00:00.000Z",
		publishedBy: "platform-operator",
		definition: { installationTrust: policy },
		...overrides,
	} as typeof policyPacks.$inferInsert);
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-publisher', 'Publisher', 'publisher'), ('org-host', 'Host', 'host')",
	);
	return {
		db,
		insert: (overrides: Record<string, unknown> = {}) =>
			insertPolicy(db, overrides),
	};
}

describe("installation trust authority", () => {
	it.each([0, 0.99])(
		"shares system heads across clients and slugs only within an invocation (sampling draw %s)",
		async (samplingDraw) => {
			const { db, insert, sqlite } = d1Fixture();
			await insert();
			await insert({ id: "other", slug: "other" });
			vi.spyOn(Math, "random").mockReturnValue(samplingDraw);
			const select = vi.spyOn(sqlite, "prepare");
			const another = createDbSession(db.$client).db;
			await withD1Ledger("request", async () => {
				expect(await getInstallationTrustPolicy(db)).toEqual(policy);
				expect(await getActiveSystemPolicy(another, "other")).not.toBeNull();
				await Promise.all(
					Array.from({ length: 16 }, () =>
						getActiveSystemPolicy(createDbSession(db.$client).db, "other"),
					),
				);
				// Replica sampling adds a telemetry probe, never another policy read.
				expect(select.mock.calls.map(([sql]) => sql)).toEqual([
					expect.stringContaining('from "policy_packs"'),
					...(samplingDraw === 0 ? ["SELECT 1"] : []),
				]);
			});
			await insert({ id: "revoked", version: 2, status: "archived" });
			await withD1Ledger("next request", async () => {
				expect(await getInstallationTrustPolicy(another)).toBeNull();
			});
		},
	);

	it("requires an exact ownerless system publication", async () => {
		for (const overrides of [
			{ organizationId: "org-publisher" },
			{ scope: "organization" },
			{ target: "app" },
			{ status: "draft" },
			{ status: "archived" },
			{ publishedAt: "invalid" },
			{ publishedBy: "" },
		]) {
			const { db, insert } = await fixture();
			await insert(overrides);
			expect(await getInstallationTrustPolicy(db)).toBeNull();
		}
	});

	it("cannot grant installation trust without a publication timestamp", async () => {
		const { db, insert } = await fixture();
		await expect(insert({ publishedAt: null })).rejects.toMatchObject({
			cause: {
				code: "23502",
				column: "published_at",
			},
		});
		expect(await getInstallationTrustPolicy(db)).toBeNull();
	});

	it("follows the published revision without trusting organization lookalikes", async () => {
		const { db, insert } = await fixture();
		await insert();
		await insert({ id: "trust-2", version: 2 });
		await insert({
			id: "tenant-trust",
			scope: "organization",
			organizationId: "org-host",
			version: 9,
		});
		expect(await getInstallationTrustPolicy(db)).toEqual(policy);
	});

	it("does not revive a previous grant when its head is revoked or malformed", async () => {
		for (const override of [
			{ status: "archived" },
			{ definition: { installationTrust: { ...policy, version: 2 } } },
			{ definition: { installationTrust: policy, unexpectedAuthority: true } },
		]) {
			const { db, insert } = await fixture();
			await insert();
			await insert({ id: "trust-2", version: 2, ...override });
			expect(await getInstallationTrustPolicy(db)).toBeNull();
		}
	});

	it("keeps reading aggregate authority from published revisions with retired scan data", async () => {
		const { db, insert } = await fixture();
		await insert({
			definition: {
				installationTrust: {
					...policy,
					catalogScan: {
						endpoints: [{ url: "https://old-tools.example/mcp" }],
					},
				},
			},
		});
		expect(await getInstallationTrustPolicy(db)).toEqual(policy);
	});

	it("reads published revisions that carry the policy pack approval posture", async () => {
		const { db, insert } = await fixture();
		await insert({
			definition: {
				installationTrust: policy,
				governancePolicy: { requireExplicitThirdPartyApprovalPolicy: false },
			},
		});
		expect(await getInstallationTrustPolicy(db)).toEqual(policy);
	});

	it("still rejects unexpected aggregate authority fields", async () => {
		const { db, insert } = await fixture();
		await insert({
			definition: {
				installationTrust: {
					...policy,
					aggregate: { ...policy.aggregate, unexpectedAuthority: true },
				},
			},
		});
		expect(await getInstallationTrustPolicy(db)).toBeNull();
	});
});
