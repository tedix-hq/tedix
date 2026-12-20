import { coreTable } from "../core-store/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../test/test-postgres";
import type { DbClient } from "../client";
import { appSecrets } from "../schema/app-secrets";
import { organizationSecrets } from "../schema/organization-secrets";
import {
	getBindingsBatch,
	listBindingsForApp,
	setBinding,
} from "./app-adapter-secret-bindings";

const CREATED_AT = "2026-01-01T00:00:00.000Z";
const UPDATED_AT = "2026-01-02T00:00:00.000Z";
let close: (() => Promise<void>) | undefined;
let db: DbClient;
let url: string;
let statements: string[];

beforeEach(async () => {
	statements = [];
	const fixture = await createMigratedPostgres((query) =>
		statements.push(query),
	);
	const { engine } = fixture;
	({ db, close } = fixture);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b');" +
			"INSERT INTO apps (id, organization_id, name, slug) VALUES ('app-a', 'org-a', 'App A', 'app-a'), ('app-b', 'org-b', 'App B', 'app-b'), ('app-other', 'org-b', 'Other app', 'app-other');",
	);
	await engine.exec(
		"INSERT INTO app_adapters (id, app_id, name, adapter_type) VALUES ('adapter-a', 'app-a', 'Adapter A', 'rpc'), ('adapter-b', 'app-b', 'Adapter B', 'rpc')",
	);
	url = fixture.url;
	vi.useFakeTimers();
	vi.setSystemTime(new Date(CREATED_AT));
}, 30_000);

afterEach(async () => {
	vi.useRealTimers();
	await close?.();
});

describe("adapter secret binding upserts", () => {
	it("inserts a first binding and returns its stored identity", async () => {
		const binding = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.token",
			"secret-a",
			"app",
		);
		expect(binding).toEqual({
			id: expect.any(String),
			adapterId: "adapter-a",
			appId: "app-a",
			configPath: "auth.token",
			secretId: "secret-a",
			secretScope: "app",
			createdAt: CREATED_AT,
			updatedAt: CREATED_AT,
		});
		expect(
			(await getBindingsBatch(db, "app-a", ["adapter-a"])).get("adapter-a"),
		).toEqual([binding]);
	});

	it("updates only the reference, scope and update timestamp", async () => {
		const original = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.token",
			"secret-a",
			"app",
		);
		vi.setSystemTime(new Date(UPDATED_AT));
		const updated = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.token",
			"secret-org",
			"organization",
		);
		expect(updated).toEqual({
			...original,
			secretId: "secret-org",
			secretScope: "organization",
			updatedAt: UPDATED_AT,
		});
		const repeated = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.token",
			"secret-org",
			"organization",
		);
		expect(repeated).toEqual(updated);
		await expect(
			setBinding(db, "adapter-a", "app-other", "auth.token", "secret-a", "app"),
		).rejects.toThrow("Failed to set binding");
		expect(
			(await getBindingsBatch(db, "app-a", ["adapter-a"])).get("adapter-a"),
		).toEqual([updated]);
		expect(
			await listBindingsForApp(db, {
				organizationId: "org-a",
				appId: "app-other",
			}),
		).toEqual([]);
	});

	it("saves concurrent same-path writes after both callers observe no binding", async () => {
		const other = await createPostgresSessionStore(url);
		onTestFinished(other.close);
		const otherWriter = other.db;
		const observations = await Promise.all([
			getBindingsBatch(db, "app-a", ["adapter-a"]),
			getBindingsBatch(otherWriter, "app-a", ["adapter-a"]),
		]);
		expect(observations.map((bindings) => bindings.size)).toEqual([0, 0]);

		const [first, second] = await Promise.all([
			setBinding(db, "adapter-a", "app-a", "auth.token", "secret-a", "app"),
			setBinding(
				otherWriter,
				"adapter-a",
				"app-a",
				"auth.token",
				"secret-org",
				"organization",
			),
		]);
		expect(second.id).toBe(first.id);
		expect(second.createdAt).toBe(first.createdAt);
		expect(first.secretId).toBe("secret-a");
		expect(second.secretId).toBe("secret-org");
		expect(second.secretScope).toBe("organization");
		const stored = (await getBindingsBatch(db, "app-a", ["adapter-a"])).get(
			"adapter-a",
		);
		expect(stored).toHaveLength(1);
		expect([first, second]).toContainEqual(stored?.[0]);
	});

	it("keeps distinct paths and adapters independent during concurrent saves", async () => {
		const bindings = await Promise.all([
			setBinding(db, "adapter-a", "app-a", "auth.token", "secret-a", "app"),
			setBinding(
				db,
				"adapter-a",
				"app-a",
				"auth.clientSecret",
				"secret-b",
				"app",
			),
			setBinding(
				db,
				"adapter-b",
				"app-b",
				"auth.token",
				"secret-org",
				"organization",
			),
		]);
		expect(new Set(bindings.map((binding) => binding.id)).size).toBe(3);
		const stored = await getBindingsBatch(db, "app-a", [
			"adapter-a",
			"adapter-b",
		]);
		expect(stored.get("adapter-a")).toEqual(
			expect.arrayContaining(bindings.slice(0, 2)),
		);
		expect(stored.get("adapter-a")).toHaveLength(2);
		expect(stored.has("adapter-b")).toBe(false);
		expect(
			(await getBindingsBatch(db, "app-b", ["adapter-b"])).get("adapter-b"),
		).toEqual([bindings[2]]);
	});

	it("reads scoped metadata without selecting encrypted or decrypted values", async () => {
		await db.insert(coreTable(db, appSecrets)).values({
			id: "shared-secret-id",
			appId: "app-a",
			name: "App token",
			hint: "app-hint",
			encryptedValue: "synthetic-app-ciphertext",
			createdAt: CREATED_AT,
			updatedAt: CREATED_AT,
		});
		await db.insert(coreTable(db, organizationSecrets)).values({
			id: "shared-secret-id",
			organizationId: "org-a",
			name: "Organization token",
			hint: "org-hint",
			encryptedValue: "synthetic-org-ciphertext",
			createdAt: CREATED_AT,
			updatedAt: CREATED_AT,
		});
		const appBinding = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.token",
			"shared-secret-id",
			"app",
		);
		const orgBinding = await setBinding(
			db,
			"adapter-a",
			"app-a",
			"auth.clientSecret",
			"shared-secret-id",
			"organization",
		);
		statements.length = 0;
		for (const metadata of [
			await listBindingsForApp(db, {
				organizationId: "org-a",
				appId: "app-a",
				adapterId: "adapter-a",
			}),
			await listBindingsForApp(db, { organizationId: "org-a", appId: "app-a" }),
		]) {
			expect(metadata).toHaveLength(2);
			expect(metadata).toEqual(
				expect.arrayContaining([
					{ ...appBinding, secretName: "App token", secretHint: "app-hint" },
					{
						...orgBinding,
						secretName: "Organization token",
						secretHint: "org-hint",
					},
				]),
			);
		}
		expect(statements).toHaveLength(2);
		for (const query of statements)
			expect(query).not.toMatch(/encrypted_value|decrypted/i);
	});
});
